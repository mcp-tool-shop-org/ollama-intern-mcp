/**
 * Corpus indexer — read files, chunk, embed in batches, persist.
 *
 * Idempotent by file hash: if a path's sha256 matches what's already in
 * the corpus under the same model_version, chunks for that path are
 * reused verbatim (no re-embedding). Files no longer in the input set
 * are dropped. New or changed files are embedded fresh.
 *
 * This means `index` can be called repeatedly in daily use without
 * burning the embed tier on unchanged content.
 *
 * Phase 7 / FT-001 event-emission policy: this module does NOT call
 * the logger directly — the report return value is the operator-facing
 * surface. Tool handlers (src/tools/corpusIndex.ts) build their own
 * `kind: "call"` event from the report; if a future call site needs to
 * emit a corpus-step event, use `buildCorpusIndexStepEvent` below
 * (op: 'pack_step', rule: 'corpus_index_step') so the closed
 * CorrelationOp enum stays tight.
 */

import { constants as fsConstants } from "node:fs";
import { realpath, lstat, open } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import type { OllamaClient } from "../ollama.js";
import { chunkDocument, clampChunkGeometry, DEFAULT_CHUNK, type ChunkOptions, type ChunkType } from "./chunker.js";
import { CORPUS_SCHEMA_VERSION, loadCorpus, saveCorpus, type CorpusChunk, type CorpusFile } from "./storage.js";
import {
  MANIFEST_SCHEMA_VERSION,
  loadManifest,
  saveManifest,
  clearCompletedMarker,
  type CorpusManifest,
  type ManifestFailedPath,
  assertSafePathAsync,
  getAllowedRootsAsync,
} from "./manifest.js";
import { withCorpusLock } from "./lock.js";
import { InternError, toErrorShape } from "../errors.js";
import { embedWithTimeout } from "../guardrails/embedTimeout.js";
import { canonicalFsPath, parentDirMissing } from "./identity.js";

const EMBED_BATCH = 64;
const INDEX_SCAN_CONCURRENCY = 16;
/** Hard cap on input file size. Prevents OOM from a user pointing at a 100GB file. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= items.length) return;
        results[idx] = await fn(items[idx]);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

/**
 * Mint a globally-unique chunk id. Folds a PATH digest into the id so two
 * DIFFERENT files with IDENTICAL content (duplicate LICENSE / template / stub
 * docs — common in doc trees) don't collide into one id and shadow each other
 * in the searcher's chunkById map / RRF fusion (M8, 2026-07 health pass).
 * Deterministic in (name, path, fileHash, index): re-indexing is stable AND
 * heals any corpus minted under the old path-less `name-contentHash-index`
 * scheme, since reused/carried chunks are re-minted through this same helper.
 */
export function mintChunkId(
  corpusName: string,
  path: string,
  fileHash: string,
  chunkIndex: number,
): string {
  const pathHash = createHash("sha256").update(path).digest("hex").slice(0, 8);
  const contentHash = fileHash.replace(/^sha256:/, "").slice(0, 8);
  return `${corpusName}-${pathHash}-${contentHash}-${chunkIndex.toString(16).padStart(6, "0")}`;
}

export interface PrefetchedFileInfo {
  hash: string;
  mtime: string;
  contentLength: number;
  /** Present for added/changed files so chunking skips a second disk read. */
  content?: string;
}

export interface IndexParams {
  name: string;
  paths: string[];
  model: string;
  chunk_chars?: number;
  chunk_overlap?: number;
  client: OllamaClient;
  /**
   * Optional pre-validated file metadata/hashes computed by `refreshCorpus`
   * (keyed by `canonicalFsPath(absPath)`) to avoid double-hashing unchanged files.
   */
  prefetchedFiles?: Map<string, PrefetchedFileInfo>;
  /**
   * Optional preloaded corpus snapshot from `refreshCorpus` to avoid reloading.
   */
  preloadedCorpus?: CorpusFile | null;
  /**
   * Optional preloaded manifest from `refreshCorpus` to avoid reloading and
   * re-validating all declared paths multiple times.
   */
  preloadedManifest?: CorpusManifest | null;
  /**
   * Optional progress callback invoked after each input file is processed
   * (success OR failure). `done` counts files that have been handled,
   * `total` is params.paths.length, `currentPath` is the path just
   * processed. Safe to ignore — purely observability. A second callback
   * fires after each embed batch with done=total+batchIdx, so callers can
   * see embed progress too; MCP tool layer can filter on `currentPath`
   * starting with "embed:" to distinguish.
   */
  onProgress?: (done: number, total: number, currentPath: string) => void;
}

/**
 * One entry per path that could not be read/hashed during indexing.
 *
 * Carries the full error shape, not just the message (F-db7db83d): the
 * `hint` is where the remedy lives (SOURCE_FILE_TOO_LARGE → "Split the
 * file or raise the cap"; SYMLINK_NOT_ALLOWED → "Pass the real file path";
 * outside-roots → "Set INTERN_CORPUS_ALLOWED_ROOTS to add more"), and
 * `retryable` is what tells a caller whether "re-run with
 * retry_failed:true" is sound advice or a loop that re-fails identically.
 * Optional so manifests written before these fields still load.
 */
export interface IndexFailedPath {
  path: string;
  reason: string;
  /** InternError code, or "INTERNAL" for a non-InternError throw. */
  code?: string;
  /** The actionable remedy the error carried. */
  hint?: string;
  /** False when a retry re-fails identically (size cap, symlink, outside roots). */
  retryable?: boolean;
  /** True on entries carried forward from a prior run's manifest. */
  carried?: boolean;
  /** True when this run never considered the path (see `carried`). */
  not_retried_this_run?: boolean;
}

export interface IndexReport {
  name: string;
  model_version: string;
  documents: number;
  chunks: number;
  total_chars: number;
  reused_chunks: number;
  newly_embedded_chunks: number;
  dropped_files: string[];
  elapsed_ms: number;
  /**
   * The tag Ollama resolved the embed model to during this index run (e.g.
   * "nomic-embed-text:latest"), captured from EmbedResponse.model on the
   * FIRST embed response. Null if no embed happened this run (pure reuse).
   * Refresh uses this to detect silent :latest drift across runs.
   */
  embed_model_resolved: string | null;
  /**
   * Additional resolved tags observed within this single refresh — populated
   * only when Ollama silently bumped `:latest` partway through a multi-batch
   * index. Rare but possible if a daemon restarts or the tag is rotated
   * mid-run. When present, chunks from the first half are embedded by the
   * original model and chunks from the second half by the new one, which
   * quietly corrupts the vector space. The index report surfaces this as a
   * warning and the manifest records it too.
   *
   * Empty or absent on the happy path (all batches returned the same tag).
   */
  embed_model_resolved_drift_within_refresh?: string[];
  /**
   * Paths that could not be read (size cap, symlink, permission denied,
   * TOCTOU, etc.) during this index run. Indexing continues past these so
   * one bad file in a batch of 1000 no longer halts the whole pass. Empty
   * array on the happy path.
   */
  failed_paths: IndexFailedPath[];
  /**
   * Entries the PRIOR manifest recorded as failed that this run did not
   * consider at all — the path is absent from the declared path set and
   * the caller did not opt into the retry queue. They are re-persisted to
   * the manifest (marked `carried`) instead of being erased, and reported
   * here so a run that quietly dropped a declared input says so out loud
   * (F-99621564). Empty on the happy path.
   */
  carried_failed_paths: IndexFailedPath[];
}

/**
 * Read a file and hash it with TOCTOU protection.
 *
 * Invariant: a successful return means "the file was in exactly this state
 * (size + mtime) when we hashed it". We stat BEFORE read (to enforce size
 * cap and symlink rejection without reading bytes first), then stat AGAIN
 * after read and fail if size or mtime drifted — that means the file
 * mutated mid-read and the hash doesn't match the returned content.
 */
export async function sha256File(
  path: string,
  roots?: string[],
): Promise<{ hash: string; mtime: string; content: string }> {
  // Symlink check FIRST — reject before any size/read or realpath work so
  // a symlink can't bypass the size cap (pointing the symlink at a 100GB
  // file after the stat but before the read) and can't leak even partial
  // bytes via error messages. Using a dedicated SYMLINK_NOT_ALLOWED code
  // instead of the generic SOURCE_PATH_NOT_FOUND so callers can tell a
  // missing file apart from a deliberately-rejected symlink.
  const lst = await lstat(path);
  if (lst.isSymbolicLink()) {
    throw new InternError(
      "SYMLINK_NOT_ALLOWED",
      `Refusing to index symlink: ${path}`,
      "Pass the real file path, not a symlink. Symlinks are rejected to avoid size-cap bypass and traversal into unintended targets.",
      false,
    );
  }
  // Resolve to a real path as a belt-and-suspenders check against
  // intermediate symlinked directories. After resolving, re-verify the
  // real path still lies under an allowed root — closes the TOCTOU gap
  // where an intermediate symlink was rotated between lstat(path) and
  // realpath(path) to point at e.g. /etc/shadow.
  const realPath = await realpath(path);
  await assertSafePathAsync(realPath, { roots, alreadyReal: true });
  // Pin identity immediately before open. When realPath === path we already
  // lstat'd it above; only re-lstat when an intermediate directory symlink
  // redirected the path (F-cb180768).
  const lstReal = realPath === path ? lst : await lstat(realPath);
  if (lstReal.isSymbolicLink()) {
    throw new InternError(
      "SYMLINK_NOT_ALLOWED",
      `Refusing to index symlink: ${path}`,
      "Pass the real file path, not a symlink. Symlinks are rejected to avoid size-cap bypass and traversal into unintended targets.",
      false,
    );
  }
  // Open the real path ONCE (O_NOFOLLOW when the platform has it) and do
  // the size-cap check, the read, and the mutation re-check all against
  // the same file handle (same inode). A path-based stat()-then-readFile()
  // is a TOCTOU: the path could be swapped to a 100GB file between the
  // size check and the read, bypassing the cap (CodeQL js/file-system-race).
  // Pinning to one fd closes that — fh.stat() reports the bytes we are
  // actually about to read. ino/dev must still match the pre-open lstat
  // so a follow that O_NOFOLLOW couldn't prevent is aborted.
  const fh = await openPinnedRead(realPath, path);
  try {
    const stBefore = await fh.stat();
    if (stBefore.ino !== lstReal.ino || stBefore.dev !== lstReal.dev) {
      throw new InternError(
        "SOURCE_PATH_NOT_FOUND",
        `File identity changed during open (TOCTOU): ${path}`,
        "The path was replaced between the allow-root check and the read. Re-run the index.",
        true,
      );
    }
    if (stBefore.size > MAX_FILE_BYTES) {
      throw new InternError(
        "SOURCE_FILE_TOO_LARGE",
        `File exceeds max size (${stBefore.size} bytes > ${MAX_FILE_BYTES} bytes cap): ${path}`,
        `Split the file or raise the cap. The 50MB limit exists to prevent OOM from a user pointing at a huge file.`,
        false,
      );
    }
    const content = await fh.readFile("utf8");
    const hash = "sha256:" + createHash("sha256").update(content).digest("hex");
    const stAfter = await fh.stat();
    if (stAfter.size !== stBefore.size || stAfter.mtimeMs !== stBefore.mtimeMs) {
      throw new InternError(
        "SOURCE_PATH_NOT_FOUND",
        `File mutated during read (TOCTOU): ${path}`,
        "Another process wrote to the file while we were hashing it. Re-run the index.",
        true,
      );
    }
    return { hash, mtime: stBefore.mtime.toISOString(), content };
  } finally {
    await fh.close();
  }
}

export async function indexCorpus(params: IndexParams): Promise<IndexReport> {
  // Serialize per corpus name. Two concurrent indexCorpus / refreshCorpus
  // calls targeting the same corpus would otherwise interleave their
  // corpus.json and manifest.json writes, producing a pair that no
  // longer describes the same state. Nested callers (refresh already
  // holding the lock) re-enter via withCorpusLock.
  return withCorpusLock(params.name, () => indexCorpusBody(params));
}

function assertChunkGeometry(chunk_chars: number, chunk_overlap: number): ChunkOptions {
  if (!Number.isFinite(chunk_chars) || !Number.isFinite(chunk_overlap)) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Invalid chunk geometry: chunk_chars=${chunk_chars}, chunk_overlap=${chunk_overlap}.`,
      "chunk_chars and chunk_overlap must be finite numbers. Re-index with explicit values.",
      false,
    );
  }
  return clampChunkGeometry({ chunk_chars, chunk_overlap });
}

/**
 * Open for hashing without following a last-component symlink that appeared
 * after realpath. Falls back to a plain read open when O_NOFOLLOW is missing
 * or rejected by the platform; callers pin ino/dev against the pre-open lstat.
 */
async function openPinnedRead(realPath: string, lexicalPath: string) {
  const nofollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  if (nofollow !== 0) {
    try {
      return await open(realPath, fsConstants.O_RDONLY | nofollow);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new InternError(
          "SYMLINK_NOT_ALLOWED",
          `Refusing to index symlink: ${lexicalPath}`,
          "Pass the real file path, not a symlink. Symlinks are rejected to avoid size-cap bypass and traversal into unintended targets.",
          false,
        );
      }
      if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EOPNOTSUPP") {
        throw err;
      }
    }
  }
  return open(realPath, "r");
}

/**
 * Record a per-path failure WITHOUT flattening the error to its message.
 *
 * This module raises exemplary code/message/hint InternErrors and then kept
 * one of the three fields, so every consumer — IndexReport,
 * RefreshReport.still_failed, corpus_health — could only print a bare
 * sentence, and none could tell a size-cap or symlink rejection (permanent)
 * from a file-lock (transient) when advising a retry (F-db7db83d).
 */
function toFailedPath(path: string, err: unknown): IndexFailedPath {
  const shape = toErrorShape(err);
  return {
    path,
    reason: shape.message,
    code: shape.code,
    hint: shape.hint,
    retryable: shape.retryable,
  };
}

/** Drop undefined optionals so the persisted manifest stays minimal. */
function toManifestFailedPath(f: IndexFailedPath): ManifestFailedPath {
  return {
    path: f.path,
    reason: f.reason,
    ...(f.code !== undefined ? { code: f.code } : {}),
    ...(f.hint !== undefined ? { hint: f.hint } : {}),
    ...(f.retryable !== undefined ? { retryable: f.retryable } : {}),
    ...(f.carried ? { carried: true } : {}),
    ...(f.not_retried_this_run ? { not_retried_this_run: true } : {}),
  };
}

/**
 * Internal: indexCorpus body. Not exported — refresh/index take the lock
 * and call through indexCorpus (reentrant).
 */
async function indexCorpusBody(params: IndexParams): Promise<IndexReport> {
  const t0 = Date.now();
  const opts: ChunkOptions = assertChunkGeometry(
    params.chunk_chars ?? DEFAULT_CHUNK.chunk_chars,
    params.chunk_overlap ?? DEFAULT_CHUNK.chunk_overlap,
  );

  // Load existing corpus (if any) to reuse unchanged chunks.
  // An out-of-date schema version throws SCHEMA_INVALID from loadCorpus —
  // treat that as "no existing corpus" so this very call can rewrite the
  // file fresh under the current schema (which is the whole point of
  // re-indexing after a bump).
  let existing: CorpusFile | null = null;
  if (params.preloadedCorpus !== undefined) {
    existing = params.preloadedCorpus;
  } else {
    try {
      existing = await loadCorpus(params.name);
    } catch (err) {
      if (err instanceof InternError && err.code === "SCHEMA_INVALID") {
        existing = null;
      } else {
        throw err;
      }
    }
  }
  // Refuse silent embed-model mismatch. Mixing vectors from different
  // embed models in one corpus ruins search — the space isn't shared.
  if (existing && existing.model_version !== params.model) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${params.name}" was indexed with embed model "${existing.model_version}"; refusing to re-index with "${params.model}".`,
      `Re-index with the original model, or pass a different corpus name to keep the new model isolated.`,
      false,
    );
  }
  // L2: reuse (skip re-embedding) is only valid when the chunk GEOMETRY also
  // matches. The reuse key is (path, content-hash) and ignored chunk_chars /
  // chunk_overlap, so a re-index with changed params kept the OLD chunking for
  // unchanged files while the manifest stamped the NEW params — a corpus whose
  // recorded geometry lied about the on-disk chunks. When params change, don't
  // populate the reuse map: every readable file re-chunks under the new geometry.
  const paramsChanged =
    existing != null &&
    (existing.chunk_chars !== opts.chunk_chars || existing.chunk_overlap !== opts.chunk_overlap);
  const reusable = new Map<string, CorpusChunk[]>();
  // H5: also index prior chunks by path alone, so a transient (non-ENOENT)
  // read failure below can carry a path's existing chunks forward verbatim
  // instead of silently dropping already-indexed content on a Windows file
  // lock / antivirus hold / editor atomic-save window. This carry stays
  // populated even when params change: a FAILED path can't be re-chunked (we
  // can't read it), and preserving its data beats losing it — the file is
  // already flagged in failed_paths.
  const priorChunksByPath = new Map<string, CorpusChunk[]>();
  if (existing && existing.model_version === params.model) {
    for (const c of existing.chunks) {
      const pathKey = canonicalFsPath(c.path);
      if (!paramsChanged) {
        const key = `${pathKey}::${c.file_hash}`;
        const arr = reusable.get(key) ?? [];
        arr.push(c);
        reusable.set(key, arr);
      }
      const byPath = priorChunksByPath.get(pathKey) ?? [];
      byPath.push(c);
      priorChunksByPath.set(pathKey, byPath);
    }
  }

  const allChunks: CorpusChunk[] = [];
  const titles: Record<string, string | null> = {};
  let reusedCount = 0;
  let newlyEmbeddedCount = 0;
  let totalChars = 0;
  const seenPaths = new Map<string, string>();

  // Preserve titles from reusable files (they were captured at previous index).
  if (existing) {
    for (const [p, t] of Object.entries(existing.titles ?? {})) {
      titles[p] = t;
    }
  }

  // Pass 1: read + hash every input, reuse where possible, collect chunks to embed.
  const toEmbedTexts: string[] = [];
  const toEmbedMeta: Array<{
    path: string;
    file_hash: string;
    file_mtime: string;
    chunk_index: number;
    char_start: number;
    char_end: number;
    text: string;
    heading_path: string[];
    chunk_type: ChunkType;
  }> = [];

  const failedPaths: IndexFailedPath[] = [];
  const allowedRoots = await getAllowedRootsAsync();
  const prefetchedFiles = params.prefetchedFiles;

  // Deduplicate params.paths up front (preserving first absolute spelling) so
  // identical strings or win32 case-aliases scan once (F-2078e84a).
  const uniqueInputs: Array<{ absPath: string; pathKey: string }> = [];
  const inputKeys = new Set<string>();
  for (const rawPath of params.paths) {
    const absPath = resolve(rawPath);
    const pathKey = canonicalFsPath(absPath);
    if (inputKeys.has(pathKey)) continue;
    inputKeys.add(pathKey);
    uniqueInputs.push({ absPath, pathKey });
  }

  type ScanOutcome =
    | { kind: "prefetched"; absPath: string; pathKey: string; prefetched: PrefetchedFileInfo }
    | { kind: "hashed"; absPath: string; pathKey: string; fileInfo: { hash: string; mtime: string; content: string } }
    | { kind: "unsafe"; absPath: string; pathKey: string; err: unknown }
    | { kind: "read_error"; absPath: string; pathKey: string; err: unknown; volumeGap: boolean };

  const scanResults = await mapWithConcurrency<
    { absPath: string; pathKey: string },
    ScanOutcome
  >(uniqueInputs, INDEX_SCAN_CONCURRENCY, async ({ absPath, pathKey }): Promise<ScanOutcome> => {
    const prefetched = prefetchedFiles?.get(pathKey);
    if (prefetched) {
      return { kind: "prefetched", absPath, pathKey, prefetched };
    }
    try {
      // Single-pass safety + hash: sha256File runs lstat → realpath →
      // assertSafePathAsync(alreadyReal) → pinned open/read/hash, avoiding a
      // redundant pre-realpath pass on every readable file.
      const fileInfo = await sha256File(absPath, allowedRoots);
      return { kind: "hashed", absPath, pathKey, fileInfo };
    } catch (err) {
      // Distinguish unsafe paths (outside allowedRoots / traversal — must NOT
      // enter seenPaths or manifest.paths) from safe-root read errors (ENOENT,
      // SYMLINK_NOT_ALLOWED under allowedRoots, size cap, TOCTOU — stay in
      // seenPaths so transient failures preserve prior chunks).
      if (err instanceof InternError && err.code === "SCHEMA_INVALID") {
        return { kind: "unsafe", absPath, pathKey, err };
      }
      // For symlinks or ENOENT/EACCES before realpath, verify whether the
      // path lies under allowedRoots so an out-of-roots symlink or missing
      // file is still rejected as unsafe (never written into manifest.paths).
      try {
        await assertSafePathAsync(absPath, { roots: allowedRoots });
      } catch (safeErr) {
        return { kind: "unsafe", absPath, pathKey, err: safeErr };
      }
      const code = (err as NodeJS.ErrnoException).code;
      const volumeGap = code === "ENOENT" && (await parentDirMissing(absPath));
      return { kind: "read_error", absPath, pathKey, err, volumeGap };
    }
  });

  // Fold scan outcomes in deterministic original input order.
  for (const outcome of scanResults) {
    const { absPath, pathKey } = outcome;
    if (outcome.kind === "unsafe") {
      // NOTE: this path is rejected BEFORE seenPaths.set, so it never
      // reaches manifest.paths and is only ever re-attempted under
      // refresh({retry_failed: true}). The manifest write below carries a
      // prior run's entry forward for exactly this reason (F-99621564).
      failedPaths.push(toFailedPath(absPath, outcome.err));
      continue;
    }
    seenPaths.set(pathKey, absPath);

    if (outcome.kind === "prefetched") {
      const { prefetched } = outcome;
      const reuseKey = `${pathKey}::${prefetched.hash}`;
      const reused = reusable.get(reuseKey);
      if (reused && reused.length > 0) {
        totalChars += prefetched.contentLength;
        allChunks.push(
          ...reused.map((c) => ({
            ...c,
            id: mintChunkId(params.name, c.path, c.file_hash, c.chunk_index),
          })),
        );
        reusedCount += reused.length;
        continue;
      }
      if (prefetched.content !== undefined) {
        totalChars += prefetched.contentLength;
        const { title, chunks } = chunkDocument(prefetched.content, opts);
        titles[absPath] = title;
        for (const ck of chunks) {
          toEmbedMeta.push({
            path: absPath,
            file_hash: prefetched.hash,
            file_mtime: prefetched.mtime,
            chunk_index: ck.index,
            char_start: ck.char_start,
            char_end: ck.char_end,
            text: ck.text,
            heading_path: ck.heading_path,
            chunk_type: ck.chunk_type,
          });
          toEmbedTexts.push(ck.text);
        }
        continue;
      }
    }

    if (outcome.kind === "read_error") {
      // Stage C humanization: capture per-file failure and continue so one
      // bad file in a batch of 1000 does not halt the whole pass.
      failedPaths.push(toFailedPath(absPath, outcome.err));
      // H5: a TRANSIENT read failure (Windows file lock, antivirus hold,
      // editor atomic-save rename window, size-cap/symlink rejection) or
      // volumeGap must not delete already-indexed content.
      const code = (outcome.err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" || outcome.volumeGap) {
        const prior = priorChunksByPath.get(pathKey);
        if (prior && prior.length > 0) {
          allChunks.push(
            ...prior.map((c) => ({
              ...c,
              id: mintChunkId(params.name, c.path, c.file_hash, c.chunk_index),
            })),
          );
          reusedCount += prior.length;
        }
      }
      continue;
    }

    // outcome.kind === "hashed" (or prefetched without content & without reusable hit)
    let fileInfo: { hash: string; mtime: string; content: string };
    if (outcome.kind === "hashed") {
      fileInfo = outcome.fileInfo;
    } else {
      try {
        fileInfo = await sha256File(absPath, allowedRoots);
      } catch (err) {
        failedPaths.push(toFailedPath(absPath, err));
        const code = (err as NodeJS.ErrnoException).code;
        const volumeGap = code === "ENOENT" && (await parentDirMissing(absPath));
        if (code !== "ENOENT" || volumeGap) {
          const prior = priorChunksByPath.get(pathKey);
          if (prior && prior.length > 0) {
            allChunks.push(
              ...prior.map((c) => ({
                ...c,
                id: mintChunkId(params.name, c.path, c.file_hash, c.chunk_index),
              })),
            );
            reusedCount += prior.length;
          }
        }
        continue;
      }
    }
    totalChars += fileInfo.content.length;
    const reuseKey = `${pathKey}::${fileInfo.hash}`;
    const reused = reusable.get(reuseKey);
    if (reused && reused.length > 0) {
      allChunks.push(
        ...reused.map((c) => ({
          ...c,
          id: mintChunkId(params.name, c.path, c.file_hash, c.chunk_index),
        })),
      );
      reusedCount += reused.length;
      continue;
    }
    // Fresh chunking for this file — heading-aware.
    const { title, chunks } = chunkDocument(fileInfo.content, opts);
    titles[absPath] = title;
    for (const ck of chunks) {
      toEmbedMeta.push({
        path: absPath,
        file_hash: fileInfo.hash,
        file_mtime: fileInfo.mtime,
        chunk_index: ck.index,
        char_start: ck.char_start,
        char_end: ck.char_end,
        text: ck.text,
        heading_path: ck.heading_path,
        chunk_type: ck.chunk_type,
      });
      toEmbedTexts.push(ck.text);
    }
  }

  // Pass 2: embed everything that needs embedding, in batches.
  // Capture the resolved tag (e.g. "nomic-embed-text:latest") from the
  // FIRST embed response — it's what the manifest uses as the freshness
  // anchor, catching silent :latest drift on refresh. We also track the
  // set of ALL resolved tags seen across batches so a mid-refresh bump
  // (daemon restart, tag rotated while we're running) is surfaced, not
  // swallowed.
  let embedModelResolved: string | null = null;
  const seenResolvedTags = new Set<string>();
  if (toEmbedTexts.length > 0) {
    for (let i = 0; i < toEmbedTexts.length; i += EMBED_BATCH) {
      const batch = toEmbedTexts.slice(i, i + EMBED_BATCH);
      // Bounded per-batch by the canonical embed budget so a wedged embed can't
      // hold a semaphore permit un-timed (H4-res).
      const resp = await embedWithTimeout(params.client, { model: params.model, input: batch });
      if (resp.embeddings.length !== batch.length) {
        throw new Error(
          `Embed returned ${resp.embeddings.length} vectors for ${batch.length} inputs`,
        );
      }
      if (typeof resp.model === "string" && resp.model.length > 0) {
        seenResolvedTags.add(resp.model);
        if (embedModelResolved === null) {
          embedModelResolved = resp.model;
        }
      }
      for (let j = 0; j < batch.length; j++) {
        const meta = toEmbedMeta[i + j];
        // ID is stable per (content-hash, chunk_index): re-indexing the
        // same content produces the same chunk IDs, and a content change
        // flips the hash so IDs can't collide across runs. Width of 6
        // hex on the index is still >16M per file, but it's now scoped
        // to file+content not to global run order.
        allChunks.push({
          id: mintChunkId(params.name, meta.path, meta.file_hash, meta.chunk_index),
          path: meta.path,
          file_hash: meta.file_hash,
          file_mtime: meta.file_mtime,
          chunk_index: meta.chunk_index,
          char_start: meta.char_start,
          char_end: meta.char_end,
          text: meta.text,
          vector: resp.embeddings[j],
          heading_path: meta.heading_path,
          chunk_type: meta.chunk_type,
        });
        newlyEmbeddedCount += 1;
      }
    }
  }

  // Drop files that were in the old corpus but not in the input.
  const droppedFiles: string[] = [];
  if (existing) {
    const previousPaths = new Set(existing.chunks.map((c) => c.path));
    for (const p of previousPaths) {
      if (!seenPaths.has(canonicalFsPath(p))) droppedFiles.push(p);
    }
  }
  for (const p of droppedFiles) delete titles[p];

  // Scope titles to paths actually present in this index.
  const livingTitles: Record<string, string | null> = {};
  for (const c of allChunks) {
    if (c.path in titles) livingTitles[c.path] = titles[c.path];
    else if (!(c.path in livingTitles)) livingTitles[c.path] = null;
  }

  const corpus: CorpusFile = {
    schema_version: CORPUS_SCHEMA_VERSION,
    name: params.name,
    model_version: params.model,
    model_digest: null,
    indexed_at: new Date().toISOString(),
    chunk_chars: opts.chunk_chars,
    chunk_overlap: opts.chunk_overlap,
    stats: {
      documents: new Set(allChunks.map((c) => canonicalFsPath(c.path))).size,
      chunks: allChunks.length,
      total_chars: totalChars,
    },
    titles: livingTitles,
    chunks: allChunks,
  };

  // M5 two-phase marker (phase 1): clear the prior manifest's completed_at
  // BEFORE overwriting the corpus, so a crash between this saveCorpus and the
  // final saveManifest below is DETECTED as a torn write (write_complete:false)
  // instead of hiding behind the last clean run's still-valid marker. No-op on
  // a first index. The final saveManifest (with completed_at) restores it.
  // F-9234c173: if saveCorpus throws, restore the previous completed_at so a
  // failed corpus write is not reported as torn (corpus unchanged, marker gone).
  const prevManifest =
    params.preloadedManifest !== undefined
      ? params.preloadedManifest
      : await loadManifest(params.name).catch(() => null);
  const prevCompletedAt = prevManifest?.completed_at;
  await clearCompletedMarker(params.name, prevManifest);
  try {
    await saveCorpus(corpus);
  } catch (err) {
    if (typeof prevCompletedAt === "string") {
      try {
        const dirty =
          prevManifest ?? (await loadManifest(params.name));
        if (dirty) {
          await saveManifest({ ...dirty, completed_at: prevCompletedAt });
        }
      } catch {
        // Best-effort restore — still throw the original saveCorpus error.
      }
    }
    throw err;
  }

  // Within-refresh drift: more than one distinct resolved tag across the
  // batches of this single run. Means Ollama silently bumped `:latest`
  // while we were streaming batches — the resulting vector space is now
  // internally inhomogeneous, and downstream search will suffer. We still
  // persist the result, but surface the drift loudly on the report AND
  // the manifest so the caller can choose to re-index.
  const withinRefreshDrift =
    seenResolvedTags.size > 1 ? [...seenResolvedTags].sort() : undefined;

  // Write the manifest alongside the corpus. The corpus is "reality";
  // the manifest is "intent" — what the caller declared should be here.
  // Refresh later reconciles the two.
  const manifestPaths = [...seenPaths.values()].sort();
  const now = new Date().toISOString();
  // Preserve the prior resolved tag when nothing was embedded this run.
  // Writing null over a previously-known value would lose the freshness anchor.
  const resolvedForManifest = embedModelResolved ?? prevManifest?.embed_model_resolved ?? null;
  // Carry forward prior failures this run never LOOKED at (F-99621564).
  //
  // Rewriting failed_paths from this run alone is correct for paths inside
  // manifest.paths — those are re-attempted every run, so their absence
  // here really does mean "resolved". It is wrong for a path assertSafePath
  // rejected: that one is pushed to failedPaths and `continue`d BEFORE
  // seenPaths.set, so it never enters manifest.paths and only a
  // refresh({retry_failed: true}) ever re-attempts it. A plain refresh
  // therefore wrote failed_paths: [] and permanently erased the record,
  // flipping corpus_health.failed_paths_count and corpus_list's
  // failed_path_count to a clean report for a file that had never been
  // indexed and never would be. The most likely first-use trigger is
  // mundane: indexing E:/AI/notes.md while allowedRoots() is the home dir.
  //
  // A carried entry is marked so an operator can tell a stale backlog from
  // a fresh failure, and clears the moment a later run reads the path
  // successfully. Deliberately NOT recorded in seenPaths: validateManifestShape
  // runs assertSafePath over paths[] at load, so an out-of-roots entry in
  // manifest.paths would make the whole manifest unloadable.
  const failedKeysThisRun = new Set(failedPaths.map((f) => canonicalFsPath(f.path)));
  const carriedFailedPaths: IndexFailedPath[] = [];
  const carriedKeys = new Set<string>();
  for (const prior of prevManifest?.failed_paths ?? []) {
    const key = canonicalFsPath(resolve(prior.path));
    // Considered this run and read cleanly → genuinely resolved, drop it.
    if (seenPaths.has(key)) continue;
    // Failed again this run → the fresh entry is authoritative.
    if (failedKeysThisRun.has(key)) continue;
    if (carriedKeys.has(key)) continue;
    carriedKeys.add(key);
    carriedFailedPaths.push({ ...prior, carried: true, not_retried_this_run: true });
  }

  // Persist failed_paths into the manifest so ollama_corpus_refresh with
  // retry_failed:true can scan them on the next run. This run's failures
  // replace the prior list; carried entries (above) are appended so a
  // backlog nothing re-attempted is not erased.
  const manifest: CorpusManifest = {
    schema_version: MANIFEST_SCHEMA_VERSION,
    name: params.name,
    paths: manifestPaths,
    embed_model: params.model,
    embed_model_resolved: resolvedForManifest,
    chunk_chars: opts.chunk_chars,
    chunk_overlap: opts.chunk_overlap,
    created_at: prevManifest?.created_at ?? now,
    updated_at: now,
    failed_paths: [...failedPaths, ...carriedFailedPaths].map(toManifestFailedPath),
    // A clean index/refresh re-establishes the "snapshot of disk" invariant
    // — clear the amend-breadcrumb so list/health stop warning. Callers who
    // re-amend after the reindex get the flag back on their next amend call.
    has_amended_content: false,
    amended_paths: [],
    ...(withinRefreshDrift
      ? { embed_model_resolved_drift_within_refresh: withinRefreshDrift }
      : {}),
    // Marker is written LAST — loaders treat a manifest without
    // `completed_at` as "the previous write was interrupted before the
    // manifest landed cleanly" and surface a warning in corpus_list.
    completed_at: now,
  };
  await saveManifest(manifest);

  return {
    name: corpus.name,
    model_version: corpus.model_version,
    documents: corpus.stats.documents,
    chunks: corpus.stats.chunks,
    total_chars: corpus.stats.total_chars,
    reused_chunks: reusedCount,
    newly_embedded_chunks: newlyEmbeddedCount,
    dropped_files: droppedFiles,
    elapsed_ms: Date.now() - t0,
    embed_model_resolved: embedModelResolved,
    ...(withinRefreshDrift ? { embed_model_resolved_drift_within_refresh: withinRefreshDrift } : {}),
    failed_paths: failedPaths,
    carried_failed_paths: carriedFailedPaths,
  };
}

/**
 * Detail payload for an operator-facing structured event a tool handler
 * can emit when it wraps a corpus index in a pack-step pipeline.
 *
 * Phase 7 / FT-001: tagged `op: 'pack_step'` so it slots into the
 * existing closed CorrelationOp enum (corpus indexing is a structured
 * multi-step operation; a separate corpus_step op would be redundant).
 * The NDJSON logger auto-merges `run_id` from ALS at write time.
 *
 * Carries the headline counters from the index report so a log-only
 * consumer can build a "indexing throughput" view without capturing
 * envelopes.
 */
export interface CorpusIndexStepEventDetail {
  /** Closed-enum op tag from observability.CorrelationOp. */
  op: "pack_step";
  /** Stable rule identifier — greppable. */
  rule: "corpus_index_step";
  /** Corpus name. */
  name: string;
  /** Documents (unique paths) in the resulting corpus. */
  documents: number;
  /** Total chunks in the resulting corpus. */
  chunks: number;
  /** Chunks reused verbatim from the existing corpus. */
  reused_chunks: number;
  /** Chunks newly embedded this run. */
  newly_embedded_chunks: number;
  /** Files that were in the prior corpus but dropped from the input. */
  dropped_file_count: number;
  /** True when Ollama bumped `:latest` mid-index (within a single run). */
  embed_model_drift_within_refresh: boolean;
  /** Number of paths that failed this run (read errors, size cap, symlink, etc.). */
  failed_path_count: number;
}

/**
 * Build the pack-step event detail for a completed index run. Pure
 * shaping — does NOT call the logger itself.
 */
export function buildCorpusIndexStepEvent(
  report: IndexReport,
): CorpusIndexStepEventDetail {
  return {
    op: "pack_step",
    rule: "corpus_index_step",
    name: report.name,
    documents: report.documents,
    chunks: report.chunks,
    reused_chunks: report.reused_chunks,
    newly_embedded_chunks: report.newly_embedded_chunks,
    dropped_file_count: report.dropped_files.length,
    embed_model_drift_within_refresh:
      Array.isArray(report.embed_model_resolved_drift_within_refresh) &&
      report.embed_model_resolved_drift_within_refresh.length > 0,
    failed_path_count: report.failed_paths.length,
  };
}
