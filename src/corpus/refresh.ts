/**
 * Corpus refresh — reconcile the corpus (reality) against its manifest
 * (intent) and report the drift in operational terms.
 *
 * Laws:
 *
 *   Manifest is the source of truth. `paths`, `embed_model`, `chunk_*`
 *   come from the manifest; refresh doesn't accept them as input. The
 *   only argument is the corpus name.
 *
 *   Deletes are real. Any path present in the corpus but absent from
 *   the manifest has its chunks removed. Any path present in the
 *   manifest but missing from disk also has its chunks removed — and
 *   the caller gets a separate `missing` list so they can tell whether
 *   the delete was intentional (manifest edit) or a disk gap.
 *
 *   Drift is legible. Every category of change surfaces by name:
 *   added / changed / unchanged / deleted / missing, plus chunk-level
 *   counts (reused / reembedded / dropped). No generic "out of date".
 *
 *   Idempotence is sacred. A no-change refresh is a no-op: no embed
 *   calls, no disk writes, no manifest bump. `no_op: true` in the
 *   report.
 *
 * Phase 7 / FT-001 event-emission policy: this module does NOT call
 * the logger directly — the report return value is the operator-facing
 * surface. Tool handlers (src/tools/corpusRefresh.ts) build their own
 * `kind: "call"` event from the report; if a future call site needs to
 * emit a corpus-step event, use `buildCorpusRefreshStepEvent` below
 * (op: 'pack_step', rule: 'corpus_refresh_step') so the closed
 * CorrelationOp enum stays tight.
 */

import { resolve } from "node:path";
import type { OllamaClient } from "../ollama.js";
import { InternError } from "../errors.js";
import { loadCorpus } from "./storage.js";
import { loadManifest, getAllowedRootsAsync } from "./manifest.js";
import { indexCorpus, sha256File, type PrefetchedFileInfo } from "./indexer.js";
import { withCorpusLock } from "./lock.js";
import { canonicalFsPath, parentDirMissing } from "./identity.js";

const REFRESH_SCAN_CONCURRENCY = 16;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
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

export interface RefreshReport {
  name: string;
  embed_model: string;
  /** Paths indexed for the first time this refresh. */
  added: string[];
  /** Paths whose sha256 changed since the last index and were re-embedded. */
  changed: string[];
  /** Paths present in manifest and on disk with matching sha256 — reused. */
  unchanged: string[];
  /** Paths whose chunks left the corpus (union of manifest-removed and disk-missing). */
  deleted: string[];
  /** Subset of `deleted`: paths the manifest still declares but disk does not have. */
  missing: string[];
  /** Chunk-level counts. */
  reused_chunks: number;
  reembedded_chunks: number;
  dropped_chunks: number;
  elapsed_ms: number;
  /** True iff the refresh made no changes at all. */
  no_op: boolean;
  /**
   * Silent :latest drift: present when the resolved tag captured during this
   * refresh differs from the one stored in the manifest at refresh start.
   * Reuse chunks are from the OLD resolved model; re-index the corpus if you
   * want uniform vector space. Null or absent when no drift (or when the
   * manifest had no prior resolved tag — e.g. migrated v1 manifest or
   * no-op refresh).
   */
  embed_model_resolved_drift?: { prior: string; current: string };
  /**
   * Drift observed WITHIN this single refresh run — set only when the
   * indexer saw more than one resolved tag across its batches (Ollama
   * bumped `:latest` mid-stream). The resulting corpus has vectors from
   * two different models; re-index for a clean baseline. Absent on the
   * happy path.
   */
  embed_model_resolved_drift_within_refresh?: string[];
  /**
   * Paths retried this run because the prior index/refresh recorded them
   * as failed. Empty when retry_failed was false or the prior manifest had
   * no failed_paths. Paths that succeed this run leave failed_paths; paths
   * that fail again end up in `still_failed` and the manifest preserves
   * them for the next retry attempt.
   */
  retried_failed: string[];
  /** Paths that failed again this run (subset of retried_failed + fresh failures on the normal path set). */
  still_failed: { path: string; reason: string }[];
  /**
   * Prior-run failures this refresh did not re-attempt — paths that never
   * entered manifest.paths (assertSafePath rejected them before they could)
   * and that `retry_failed` did not pull into the live set. They are
   * preserved in the manifest rather than erased, and named here so a
   * refresh that reports `still_failed: []` cannot read as "all clear"
   * while a declared input remains unindexed (F-99621564). Empty on the
   * happy path and on a no-op refresh (which rewrites nothing).
   */
  carried_failed_paths: { path: string; reason: string }[];
}

export interface RefreshParams {
  name: string;
  /** Active embed model. Must match the manifest or refresh refuses. */
  model: string;
  client: OllamaClient;
  /**
   * When true, re-attempt any paths that the previous index/refresh
   * recorded as failed (persisted in manifest.failed_paths). Default false
   * — a normal refresh honors the manifest's declared paths and nothing
   * else. Useful after the user fixes permissions / removes a stale
   * symlink / resizes a file below the cap and wants to retry without
   * re-indexing the entire corpus.
   */
  retry_failed?: boolean;
}

async function sha256FileWithEnoentRetry(
  absPath: string,
  roots: string[],
): Promise<{ hash: string; mtime: string; content: string }> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await sha256File(absPath, roots);
    } catch (err) {
      lastErr = err;
      if ((err as NodeJS.ErrnoException).code !== "ENOENT" || attempt === 2) throw err;
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw lastErr;
}

interface PathClassification {
  path: string;
  klass: "added" | "changed" | "unchanged" | "missing" | "unreadable";
  file_hash: string | null;
}

export async function refreshCorpus(params: RefreshParams): Promise<RefreshReport> {
  // Serialize against concurrent index/refresh on the same corpus name
  // so corpus.json and manifest.json writes don't interleave across calls.
  return withCorpusLock(params.name, () => refreshCorpusUnlocked(params));
}

async function refreshCorpusUnlocked(params: RefreshParams): Promise<RefreshReport> {
  const t0 = Date.now();

  const manifest = await loadManifest(params.name);
  if (!manifest) {
    throw new InternError(
      "SCHEMA_INVALID",
      `No manifest found for corpus "${params.name}".`,
      `Either the corpus name is wrong, or it has never been indexed. Run ollama_corpus_list to see every corpus currently on disk. If the name is correct but unseen, run ollama_corpus_index({ name: "${params.name}", paths: [...] }) first — that writes the manifest as a side effect, and refresh can reconcile intent vs reality from then on.`,
      false,
    );
  }
  if (manifest.embed_model !== params.model) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Manifest for corpus "${params.name}" declares embed model "${manifest.embed_model}", but the active embed tier is "${params.model}".`,
      `Mixing vectors across embed models gives meaningless similarity scores — refusing by design. Two fixes: (a) switch the active embed tier back to "${manifest.embed_model}" so refresh reuses existing vectors; or (b) re-run ollama_corpus_index({ name: "${params.name}", paths: [...] }) to rebuild the whole corpus under "${params.model}". Refresh will NOT re-embed across models.`,
      false,
    );
  }

  // Load existing corpus — out-of-date schema is treated as "no corpus";
  // the re-index step below will rewrite it cleanly under the current schema.
  let existing = null;
  try {
    existing = await loadCorpus(params.name);
  } catch (err) {
    if (err instanceof InternError && err.code === "SCHEMA_INVALID") existing = null;
    else throw err;
  }

  // Build a hash→paths lookup from the existing corpus so we can detect
  // which manifest paths are unchanged / changed / added without re-reading
  // any file more than once.
  const priorHashByPath = new Map<string, string>();
  const priorPathOriginal = new Map<string, string>();
  if (existing) {
    for (const c of existing.chunks) {
      const key = canonicalFsPath(c.path);
      priorHashByPath.set(key, c.file_hash);
      if (!priorPathOriginal.has(key)) priorPathOriginal.set(key, c.path);
    }
  }

  // Classify every manifest path (single bounded-concurrency read/hash pass).
  // Retain file content ONLY for added/changed files; unchanged files pass
  // just { hash, mtime, contentLength } into indexCorpus so it never re-hashes
  // them or buffers unchanged file bodies in memory.
  const manifestAbs = manifest.paths.map((p) => resolve(p));
  const allowedRoots = await getAllowedRootsAsync();
  const prefetchedFiles = new Map<string, PrefetchedFileInfo>();
  const classifications: PathClassification[] = await mapWithConcurrency(
    manifestAbs,
    REFRESH_SCAN_CONCURRENCY,
    async (absPath): Promise<PathClassification> => {
      let info: { hash: string; mtime: string; content: string };
      try {
        info = await sha256FileWithEnoentRetry(absPath, allowedRoots);
      } catch (err) {
        // H5: distinguish a genuinely-absent file from a transient read error.
        // Brief ENOENT is retried (editor atomic-save window). Remaining ENOENT
        // is "missing" only when the parent directory still exists. Parent-dir
        // ENOENT (unmounted volume / missing share) is "unreadable": chunks and
        // intent survive. Any OTHER failure stays "unreadable" as before.
        const code = (err as NodeJS.ErrnoException).code;
        const klass =
          code === "ENOENT" && !(await parentDirMissing(absPath)) ? "missing" : "unreadable";
        return { path: absPath, klass, file_hash: null };
      }
      const key = canonicalFsPath(absPath);
      const prior = priorHashByPath.get(key);
      if (prior === undefined) {
        prefetchedFiles.set(key, {
          hash: info.hash,
          mtime: info.mtime,
          contentLength: info.content.length,
          content: info.content,
        });
        return { path: absPath, klass: "added", file_hash: info.hash };
      }
      if (prior === info.hash) {
        prefetchedFiles.set(key, {
          hash: info.hash,
          mtime: info.mtime,
          contentLength: info.content.length,
        });
        return { path: absPath, klass: "unchanged", file_hash: info.hash };
      }
      prefetchedFiles.set(key, {
        hash: info.hash,
        mtime: info.mtime,
        contentLength: info.content.length,
        content: info.content,
      });
      return { path: absPath, klass: "changed", file_hash: info.hash };
    },
  );

  // Paths that were in the corpus but not in the manifest → explicit delete.
  const manifestAbsSet = new Set(manifestAbs.map(canonicalFsPath));
  const explicitlyRemoved = [...priorPathOriginal.entries()]
    .filter(([key]) => !manifestAbsSet.has(key))
    .map(([, orig]) => orig);

  const added = classifications.filter((c) => c.klass === "added").map((c) => c.path);
  const changed = classifications.filter((c) => c.klass === "changed").map((c) => c.path);
  const unchanged = classifications.filter((c) => c.klass === "unchanged").map((c) => c.path);
  const missing = classifications.filter((c) => c.klass === "missing").map((c) => c.path);
  // H5: paths that failed to read with a NON-ENOENT (transient) error. They
  // stay live (handed to the indexer, which preserves their chunks and
  // records them in failed_paths) — never silently deleted like `missing`.
  const unreadable = classifications.filter((c) => c.klass === "unreadable").map((c) => c.path);

  // Union of deletes: manifest-removed plus disk-missing. Both mean
  // "chunks for this path are no longer in the corpus after refresh".
  const deleted = [...explicitlyRemoved, ...missing].sort();

  // Retry queue: paths the previous run recorded as failed. Only scanned
  // when the caller explicitly opts in — otherwise a refresh honors the
  // declared path set and nothing else.
  const priorFailed = params.retry_failed ? (manifest.failed_paths ?? []) : [];
  const retryPaths: string[] = [];
  const retrySeen = new Set<string>();
  for (const f of priorFailed) {
    const abs = resolve(f.path);
    const key = canonicalFsPath(abs);
    if (retrySeen.has(key)) continue;
    retrySeen.add(key);
    retryPaths.push(abs);
  }
  // Avoid double-indexing: a path that's both in manifest.paths AND in
  // failed_paths only needs to appear in the livePaths list once.
  const retryExtraPaths = retryPaths.filter((p) => !manifestAbsSet.has(canonicalFsPath(p)));

  // No-op detection. Nothing to do → don't touch anything, don't bump
  // manifest.updated_at, don't call the indexer at all. A pending retry
  // counts as work even if nothing else drifted.
  const noOp =
    added.length === 0 &&
    changed.length === 0 &&
    deleted.length === 0 &&
    // An unreadable declared path is unresolved work: re-run the indexer so
    // it re-attempts the read (transient locks often clear) and records the
    // failure, rather than treating a locked file as "nothing to do".
    unreadable.length === 0 &&
    retryExtraPaths.length === 0;
  if (noOp) {
    return {
      name: params.name,
      embed_model: manifest.embed_model,
      added,
      changed,
      unchanged: unchanged.sort(),
      deleted,
      missing: missing.sort(),
      reused_chunks: existing?.chunks.length ?? 0,
      reembedded_chunks: 0,
      dropped_chunks: 0,
      elapsed_ms: Date.now() - t0,
      no_op: true,
      retried_failed: [],
      still_failed: [],
      // A no-op never calls the indexer, so the manifest (and any failed
      // backlog on it) is left exactly as found — nothing to carry.
      carried_failed_paths: [],
    };
  }

  // Fail closed: every declared path ENOENT (and nothing else to do) must
  // not rewrite corpus JSON + manifest to empty. Intent survives on disk.
  const allDeclaredMissing =
    classifications.length > 0 &&
    missing.length === classifications.length &&
    unreadable.length === 0 &&
    retryExtraPaths.length === 0;
  if (allDeclaredMissing) {
    throw new InternError(
      "SOURCE_PATH_NOT_FOUND",
      `Refresh of corpus "${params.name}" found every declared path missing (ENOENT). Refusing to rewrite the corpus empty.`,
      `The manifest still lists ${missing.length} path(s). Check that the source volume is mounted and the files exist. Re-run refresh after restoring them — the path list was not dropped.`,
      true,
    );
  }

  // Live paths = every declared manifest path (including missing, so intent
  // is not rewritten from the live-only subset) + retry extras. The indexer
  // drops chunks for genuine file-ENOENT but keeps the path in seenPaths.
  const livePaths = [
    ...classifications.map((c) => c.path),
    ...retryExtraPaths,
  ];

  // Already hold the corpus lock; indexCorpus re-enters the same key.
  // Pass pre-validated hashes/contents and preloaded corpus/manifest so
  // indexCorpus does not double-hash unchanged files or reload/re-validate
  // the manifest multiple times. indexCorpus also preserves
  // embed_model_resolved on pure reuse and stamps updated_at/completed_at.
  const indexReport = await indexCorpus({
    name: params.name,
    paths: livePaths,
    model: params.model,
    chunk_chars: manifest.chunk_chars,
    chunk_overlap: manifest.chunk_overlap,
    client: params.client,
    prefetchedFiles,
    preloadedCorpus: existing,
    preloadedManifest: manifest,
  });

  // Dropped chunks = prior chunks that didn't survive. Since reused chunks
  // are preserved verbatim, dropped = prev - reused.
  const prevChunkCount = existing?.chunks.length ?? 0;
  const droppedChunks = Math.max(0, prevChunkCount - indexReport.reused_chunks);

  // Silent :latest drift: if Ollama resolved the embed tag to a different
  // id this run than the one stored in the manifest at refresh start,
  // surface it so the caller knows some chunks are from the old model.
  // Report-only — we don't forcibly re-embed. Callers who want uniform
  // vector space re-run ollama_corpus_index.
  //
  // Suppression rules (noise reduction):
  //   - prior === null: the manifest never captured a resolved tag
  //     (migrated v1 manifest, or no prior embed). There's nothing to
  //     compare against — don't fabricate a drift report.
  //   - current === null: no embed fired this run (pure reuse). We
  //     learned nothing new about the resolved tag, so we can't claim drift.
  //   - A no_op refresh also can't reach this code path — the early
  //     return above ensures it.
  const priorResolved = manifest.embed_model_resolved;
  const currentResolved = indexReport.embed_model_resolved;
  const drift =
    priorResolved !== null && currentResolved !== null && priorResolved !== currentResolved
      ? { prior: priorResolved, current: currentResolved }
      : undefined;

  // Retry accounting: which of the retryExtraPaths actually succeeded
  // (hash now present in the refreshed corpus) and which failed again
  // (still in indexReport.failed_paths).
  const freshFailedByPath = new Map(
    indexReport.failed_paths.map((f) => [resolve(f.path), f.reason]),
  );
  const retriedFailed = retryPaths;
  const stillFailed = indexReport.failed_paths.map((f) => ({
    path: resolve(f.path),
    reason: f.reason,
  }));
  // Backlog the indexer preserved rather than re-attempted. Kept OUT of
  // still_failed, whose contract is "subset of retried_failed that failed
  // again" — these were never retried.
  const carriedFailed = indexReport.carried_failed_paths.map((f) => ({
    path: resolve(f.path),
    reason: f.reason,
  }));
  // Silence the "unused" warning in some editors — the map is intentionally
  // kept for future callers who want per-path reason lookups.
  void freshFailedByPath;

  return {
    name: params.name,
    embed_model: manifest.embed_model,
    added: added.sort(),
    changed: changed.sort(),
    unchanged: unchanged.sort(),
    deleted,
    missing: missing.sort(),
    reused_chunks: indexReport.reused_chunks,
    reembedded_chunks: indexReport.newly_embedded_chunks,
    dropped_chunks: droppedChunks,
    elapsed_ms: Date.now() - t0,
    no_op: false,
    retried_failed: retriedFailed,
    still_failed: stillFailed,
    carried_failed_paths: carriedFailed,
    ...(drift ? { embed_model_resolved_drift: drift } : {}),
    ...(indexReport.embed_model_resolved_drift_within_refresh
      ? { embed_model_resolved_drift_within_refresh: indexReport.embed_model_resolved_drift_within_refresh }
      : {}),
  };
}

/**
 * Detail payload for an operator-facing structured event a tool handler
 * can emit when it wraps a corpus refresh in a pack-step pipeline.
 *
 * Phase 7 / FT-001: tagged `op: 'pack_step'` so it slots into the
 * existing closed CorrelationOp enum (corpus refresh is a structured
 * multi-step operation; a separate corpus_step op would be redundant).
 * The NDJSON logger auto-merges `run_id` from ALS at write time.
 *
 * Carries the same drift signals the report exposes so a log-only
 * consumer (one that doesn't capture envelopes) can still answer "did
 * this refresh re-embed anything? did Ollama bump :latest mid-stream?"
 */
export interface CorpusRefreshStepEventDetail {
  /** Closed-enum op tag from observability.CorrelationOp. */
  op: "pack_step";
  /** Stable rule identifier — greppable. */
  rule: "corpus_refresh_step";
  /** Corpus name. */
  name: string;
  /** True iff nothing changed and the refresh was a no-op. */
  no_op: boolean;
  /** Chunks reused from the existing corpus. */
  reused_chunks: number;
  /** Chunks newly embedded this refresh. */
  reembedded_chunks: number;
  /** Chunks dropped this refresh (old chunks that didn't survive). */
  dropped_chunks: number;
  /** True when Ollama silently bumped `:latest` between this refresh and the prior one. */
  embed_model_drift_detected: boolean;
  /** True when Ollama bumped `:latest` mid-refresh (within a single run). */
  embed_model_drift_within_refresh: boolean;
  /** Number of paths that failed this run (read errors, size cap, symlink, etc.). */
  failed_path_count: number;
}

/**
 * Build the pack-step event detail for a completed refresh. Pure
 * shaping — does NOT call the logger itself. Use from tool handlers
 * that wrap a `refreshCorpus` call inside a pack-style pipeline.
 */
export function buildCorpusRefreshStepEvent(
  report: RefreshReport,
): CorpusRefreshStepEventDetail {
  return {
    op: "pack_step",
    rule: "corpus_refresh_step",
    name: report.name,
    no_op: report.no_op,
    reused_chunks: report.reused_chunks,
    reembedded_chunks: report.reembedded_chunks,
    dropped_chunks: report.dropped_chunks,
    embed_model_drift_detected: report.embed_model_resolved_drift !== undefined,
    embed_model_drift_within_refresh:
      Array.isArray(report.embed_model_resolved_drift_within_refresh) &&
      report.embed_model_resolved_drift_within_refresh.length > 0,
    failed_path_count: report.still_failed.length,
  };
}
