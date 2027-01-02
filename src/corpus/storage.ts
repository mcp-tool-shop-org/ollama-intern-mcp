/**
 * Corpus persistence — one JSON file per named corpus.
 *
 * Location: ~/.ollama-intern/corpora/<name>.json  (override via INTERN_CORPUS_DIR)
 *
 * Schema is explicitly versioned so we can evolve without silent breakage.
 * Raw vectors are stored (this file is the database), but they never reach
 * Claude — search handlers strip them before returning.
 */

import { open, readdir, realpath, stat } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { InternError, toErrorShape } from "../errors.js";
import { loadManifest } from "./manifest.js";
import { atomicWriteFile } from "./atomicWrite.js";
import { withCorpusLock } from "./lock.js";
import { canonicalCorpusKey, canonicalFsPath } from "./identity.js";
import type { LexicalIndex } from "./lexical.js";
import type { NormalizedVectorIndex } from "../embedMath.js";

export const CORPUS_SCHEMA_VERSION = 2;
/**
 * Hard cap on in-memory chunk count per corpus. A single JSON file that
 * holds 1M+ chunks will blow past Node's string-length ceiling and OOM on
 * write. If you hit this, split the corpus.
 */
export const MAX_CHUNKS = 100_000;
/**
 * Stamped into every write so a newer-schema file is never silently
 * downgraded by an older build. Resolved at import time from the running
 * package version.
 */
const PKG_VERSION = (() => {
  try {
    const pkgUrl = new URL("../../package.json", import.meta.url);
    const raw = readFileSync(fileURLToPath(pkgUrl), "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
})();
export const SCHEMA_WRITER_VERSION = PKG_VERSION;

export type ChunkType = "heading" | "paragraph" | "code" | "list" | "frontmatter";

export interface CorpusChunk {
  id: string;
  path: string;
  file_hash: string;
  file_mtime: string;
  chunk_index: number;
  char_start: number;
  char_end: number;
  text: string;
  vector: number[];
  heading_path: string[];
  chunk_type: ChunkType;
}

export interface CorpusFile {
  schema_version: number;
  /**
   * Package version that wrote this file. Used to reject the case where a
   * newer build wrote the corpus and an older build (still on the same
   * schema number) loads it and silently downgrades. Optional for
   * backward-compat with files written before this field existed.
   */
  schema_version_written_by?: string;
  name: string;
  model_version: string;
  model_digest: string | null;
  indexed_at: string;
  chunk_chars: number;
  chunk_overlap: number;
  stats: {
    documents: number;
    chunks: number;
    total_chars: number;
  };
  titles: Record<string, string | null>;
  chunks: CorpusChunk[];
}

/** semver-ish compare: returns -1 if a<b, 0 if equal, 1 if a>b. Falls back to 0 on parse error. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => parseInt(n, 10));
  const pb = b.split(".").map((n) => parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    const ai = pa[i] ?? 0;
    const bi = pb[i] ?? 0;
    if (Number.isNaN(ai) || Number.isNaN(bi)) return 0;
    if (ai < bi) return -1;
    if (ai > bi) return 1;
  }
  return 0;
}

export function corpusDir(): string {
  return process.env.INTERN_CORPUS_DIR ?? join(homedir(), ".ollama-intern", "corpora");
}

export function corpusPath(name: string): string {
  return join(corpusDir(), `${canonicalCorpusKey(name)}.json`);
}

const NAME_RX = /^[a-zA-Z0-9_-]+$/;

export function assertValidCorpusName(name: string): void {
  if (!NAME_RX.test(name)) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Invalid corpus name "${name}"`,
      "Corpus names must match [a-zA-Z0-9_-]+ so they map safely to filenames.",
      false,
    );
  }
}

const CORPUS_CACHE_MAX_ENTRIES = 16;

interface CorpusCacheEntry {
  mtimeMs: number;
  size: number;
  corpus: CorpusFile;
  lexicalIndex: LexicalIndex | null;
  vectorIndex: NormalizedVectorIndex | null;
}

const corpusCache = new Map<string, CorpusCacheEntry>();
const cachedCorpusEntries = new WeakMap<CorpusFile, CorpusCacheEntry>();
let corpusCacheHits = 0;
let corpusCacheMisses = 0;
let corpusCacheInvalidations = 0;

function freezeCorpusSnapshot(corpus: CorpusFile): CorpusFile {
  Object.freeze(corpus.stats);
  Object.freeze(corpus.titles);
  for (const chunk of corpus.chunks) {
    Object.freeze(chunk.heading_path);
    Object.freeze(chunk.vector);
    Object.freeze(chunk);
  }
  Object.freeze(corpus.chunks);
  return Object.freeze(corpus);
}

/**
 * Clear the in-memory corpus + BM25 lexical-index cache (for tests or
 * explicit cache resets).
 */
export function clearCorpusCache(): void {
  corpusCache.clear();
  corpusCacheHits = 0;
  corpusCacheMisses = 0;
  corpusCacheInvalidations = 0;
}

/** Read-only snapshot of corpus cache counters (useful for observability/tests). */
export function getCorpusCacheStats(): {
  entries: number;
  hits: number;
  misses: number;
  invalidations: number;
} {
  return {
    entries: corpusCache.size,
    hits: corpusCacheHits,
    misses: corpusCacheMisses,
    invalidations: corpusCacheInvalidations,
  };
}

/**
 * Return the lazily cached BM25 LexicalIndex attached to an immutable corpus
 * snapshot returned by {@link loadCorpus}, or null if `corpus` is not a cached
 * snapshot (e.g. a filtered subset or a caller-constructed mutable object).
 */
export function getCachedLexicalIndex(corpus: CorpusFile): LexicalIndex | null {
  return cachedCorpusEntries.get(corpus)?.lexicalIndex ?? null;
}

/**
 * Attach a freshly built BM25 LexicalIndex to the cache entry owning `corpus`.
 * No-op when `corpus` is not an immutable cached snapshot.
 */
export function setCachedLexicalIndex(corpus: CorpusFile, index: LexicalIndex): void {
  const entry = cachedCorpusEntries.get(corpus);
  if (entry) {
    entry.lexicalIndex = index;
  }
}

/**
 * Return the lazily cached pre-normalized Float32Array vector matrix attached
 * to an immutable corpus snapshot returned by {@link loadCorpus}, or null if
 * `corpus` is not a cached snapshot.
 */
export function getCachedVectorIndex(corpus: CorpusFile): NormalizedVectorIndex | null {
  return cachedCorpusEntries.get(corpus)?.vectorIndex ?? null;
}

/**
 * Attach a freshly built pre-normalized Float32Array vector matrix to the cache
 * entry owning `corpus`. No-op when `corpus` is not an immutable cached snapshot.
 */
export function setCachedVectorIndex(corpus: CorpusFile, index: NormalizedVectorIndex): void {
  const entry = cachedCorpusEntries.get(corpus);
  if (entry) {
    entry.vectorIndex = index;
  }
}

function invalidateCorpusCacheForPath(path: string): void {
  const key = canonicalFsPath(path);
  if (corpusCache.delete(key)) {
    corpusCacheInvalidations += 1;
  }
}

export async function loadCorpus(name: string): Promise<CorpusFile | null> {
  assertValidCorpusName(name);
  const path = corpusPath(name);
  let resolvedPath: string;
  try {
    resolvedPath = await realpath(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      invalidateCorpusCacheForPath(path);
      return null;
    }
    throw err;
  }
  const canonicalPath = canonicalFsPath(resolvedPath);

  let fh;
  try {
    fh = await open(resolvedPath, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      invalidateCorpusCacheForPath(path);
      invalidateCorpusCacheForPath(canonicalPath);
      return null;
    }
    throw err;
  }

  let st;
  let raw: string;
  try {
    st = await fh.stat();
    const existing = corpusCache.get(canonicalPath);
    if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
      // Refresh LRU order.
      corpusCache.delete(canonicalPath);
      corpusCache.set(canonicalPath, existing);
      corpusCacheHits += 1;
      return existing.corpus;
    }
    if (existing) {
      corpusCache.delete(canonicalPath);
      corpusCacheInvalidations += 1;
    }
    corpusCacheMisses += 1;

    raw = await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
  let parsed: Partial<CorpusFile> & { schema_version?: number };
  try {
    parsed = JSON.parse(raw) as Partial<CorpusFile> & { schema_version?: number };
  } catch {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is not valid JSON. File: ${path}`,
      `Re-index to rewrite: ollama_corpus_index({ name: "${name}", paths: [<your source paths>] }). The file is corrupt or truncated.`,
      false,
    );
  }
  const found = parsed.schema_version;
  if (found !== CORPUS_SCHEMA_VERSION) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is at schema v${found ?? "unknown"}; this build expects v${CORPUS_SCHEMA_VERSION}. File: ${path}`,
      `Re-index to upgrade in place: ollama_corpus_index({ name: "${name}", paths: [<your source paths>] }). No migration is performed — the re-index rewrites ${path} with the current schema.`,
      false,
    );
  }
  // Refuse to load a corpus that was written by a newer pkg version than
  // ours. Same schema number, but a newer build may have added fields the
  // current build would lose on the next write.
  const writtenBy = parsed.schema_version_written_by;
  if (typeof writtenBy === "string" && compareVersions(writtenBy, SCHEMA_WRITER_VERSION) > 0) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" was written by v${writtenBy}; this build is v${SCHEMA_WRITER_VERSION} and refuses to downgrade. File: ${path}`,
      `Upgrade ollama-intern-mcp to v${writtenBy} or newer, or re-index after downgrading the package deliberately.`,
      false,
    );
  }
  const validated = freezeCorpusSnapshot(validateCorpusShape(name, path, parsed));
  const entry: CorpusCacheEntry = {
    mtimeMs: st.mtimeMs,
    size: st.size,
    corpus: validated,
    lexicalIndex: null,
    vectorIndex: null,
  };
  corpusCache.set(canonicalPath, entry);
  cachedCorpusEntries.set(validated, entry);
  // Bounded LRU eviction.
  while (corpusCache.size > CORPUS_CACHE_MAX_ENTRIES) {
    const oldestKey = corpusCache.keys().next().value;
    if (oldestKey === undefined) break;
    corpusCache.delete(oldestKey);
  }
  return validated;
}

function validateCorpusShape(
  name: string,
  filePath: string,
  parsed: Partial<CorpusFile>,
): CorpusFile {
  const hint = `Re-index to rewrite: ollama_corpus_index({ name: "${name}", paths: [<your source paths>] }). The file is corrupt or truncated.`;
  if (typeof parsed.name !== "string" || parsed.name.length === 0) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is missing a name. File: ${filePath}`,
      hint,
      false,
    );
  }
  if (typeof parsed.model_version !== "string" || parsed.model_version.length === 0) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is missing model_version. File: ${filePath}`,
      hint,
      false,
    );
  }
  if (!Number.isFinite(parsed.chunk_chars) || !Number.isFinite(parsed.chunk_overlap)) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" has invalid chunk_chars/chunk_overlap. File: ${filePath}`,
      hint,
      false,
    );
  }
  const stats = parsed.stats;
  if (
    stats === null ||
    typeof stats !== "object" ||
    Array.isArray(stats) ||
    !Number.isFinite(stats.documents) ||
    !Number.isFinite(stats.chunks) ||
    !Number.isFinite(stats.total_chars)
  ) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is missing stats. File: ${filePath}`,
      hint,
      false,
    );
  }
  if (parsed.titles === null || typeof parsed.titles !== "object" || Array.isArray(parsed.titles)) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is missing titles. File: ${filePath}`,
      hint,
      false,
    );
  }
  if (!Array.isArray(parsed.chunks)) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" has invalid chunks. File: ${filePath}`,
      hint,
      false,
    );
  }
  for (const c of parsed.chunks) {
    if (
      !c ||
      typeof c !== "object" ||
      typeof c.id !== "string" ||
      typeof c.path !== "string" ||
      typeof c.text !== "string" ||
      !Array.isArray(c.vector)
    ) {
      throw new InternError(
        "SCHEMA_INVALID",
        `Corpus "${name}" has invalid chunks. File: ${filePath}`,
        hint,
        false,
      );
    }
  }
  return parsed as CorpusFile;
}

/**
 * On win32, refuse a second corpus name that casefolds onto an existing
 * file whose stored `name` uses different spelling (Notes vs notes).
 */
export function rejectWin32NameAlias(name: string, path: string): void {
  if (process.platform !== "win32") return;
  if (!existsSync(path)) return;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { name?: string };
    if (
      typeof parsed.name === "string" &&
      parsed.name !== name &&
      canonicalCorpusKey(parsed.name) === canonicalCorpusKey(name)
    ) {
      throw new InternError(
        "SCHEMA_INVALID",
        `Corpus name "${name}" aliases existing corpus "${parsed.name}" on this case-insensitive filesystem.`,
        `Use the existing name "${parsed.name}" instead of "${name}".`,
        false,
      );
    }
  } catch (err) {
    if (err instanceof InternError) throw err;
    // Malformed existing file — the upcoming write is the recovery path.
  }
}

export async function saveCorpus(corpus: CorpusFile): Promise<void> {
  return withCorpusLock(corpus.name, () => saveCorpusUnlocked(corpus));
}

async function saveCorpusUnlocked(corpus: CorpusFile): Promise<void> {
  assertValidCorpusName(corpus.name);
  rejectWin32NameAlias(corpus.name, corpusPath(corpus.name));
  // Refuse to serialize absurdly large corpora — a single JSON.stringify
  // over 100k+ chunks will hit Node's max string length and OOM.
  if (corpus.chunks.length > MAX_CHUNKS) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${corpus.name}" has ${corpus.chunks.length} chunks; cap is ${MAX_CHUNKS}.`,
      `Split this into multiple smaller corpora (e.g. by directory or topic). A single JSON file this large will blow Node's string-length ceiling on write.`,
      false,
    );
  }
  const path = corpusPath(corpus.name);
  // Stamp the writer version so older builds can refuse to downgrade.
  const stamped: CorpusFile = { ...corpus, schema_version_written_by: SCHEMA_WRITER_VERSION };
  const payload = JSON.stringify(stamped);
  // Observability: payload size in bytes (UTF-8) so ops can spot runaway growth.
  // Using Buffer.byteLength is accurate for non-ASCII content.
  // eslint-disable-next-line no-console
  console.error(`[corpus:save] name=${corpus.name} chunks=${corpus.chunks.length} bytes=${Buffer.byteLength(payload, "utf8")}`);
  // Atomic write: tmp+fsync+rename. If Node crashes mid-write the original
  // file is intact — rename on the same filesystem is atomic on both POSIX
  // and NTFS. Shared with saveManifest via atomicWriteFile so the two
  // halves of "one logical state" (corpus JSON + manifest JSON) get the
  // same durability treatment.
  await atomicWriteFile(path, payload);
  invalidateCorpusCacheForPath(path);
  try {
    invalidateCorpusCacheForPath(await realpath(path));
  } catch {
    // Best-effort realpath invalidation — mtimeMs/size guard still catches drift.
  }
}

export interface CorpusSummary {
  name: string;
  model_version: string;
  indexed_at: string;
  documents: number;
  chunks: number;
  total_chars: number;
  bytes_on_disk: number;
  /**
   * Number of paths the last index/refresh recorded as failed to read
   * (symlink, size cap, TOCTOU, permission). 0 on the happy path. Non-zero
   * means callers should consider ollama_corpus_refresh({retry_failed: true}).
   */
  failed_path_count?: number;
  /**
   * False when the manifest is missing `completed_at` — the previous
   * mutation landed the corpus JSON but was interrupted before the
   * manifest completed. Absent (undefined) on legacy pre-Stage-B+C
   * manifests that never had the marker. Treat undefined as "unknown, not
   * necessarily bad"; treat false as "run corpus_refresh to restore
   * inter-file consistency".
   */
  write_complete?: boolean;
}

/**
 * A corpus file that is present on disk but could NOT be loaded. Carries
 * the structured error so a caller can name the corpus and its remedy
 * instead of silently reporting one fewer corpus.
 */
export interface CorpusSkip {
  /** Corpus name, from the filename stem — the payload itself is unreadable. */
  name: string;
  /** InternError code (SCHEMA_INVALID, …) or "INTERNAL" for anything else. */
  code: string;
  message: string;
  /** The error's own remedy, plus the concrete re-index command. */
  hint: string;
}

/** What `listCorporaDetailed` returns: the loadable corpora AND the failures. */
export interface CorpusListing {
  summaries: CorpusSummary[];
  /** Empty on the happy path. See {@link CorpusSkip}. */
  skipped: CorpusSkip[];
}

/**
 * List every corpus in the corpus dir, reporting BOTH the ones that loaded
 * and the ones that did not (F-be077540).
 *
 * A corpus whose payload JSON can't be parsed used to be dropped from the
 * array with the reason written only to the server's stderr — which an MCP
 * client never sees — so a directory in which every corpus failed to load
 * returned `[]`, byte-identical to "you have never indexed anything". The
 * causes are not exotic: a schema_version other than 2 (loadManifest has a
 * v1→v2 migration, loadCorpus has none), a schema_version_written_by newer
 * than the running build (a downgrade — exactly when the operator most
 * needs telling), and every SCHEMA_INVALID validateCorpusShape raises.
 *
 * This is the same inconsistency wave 4 closed for the manifest half (an
 * invalid manifest surfaces as write_complete:false rather than being
 * swallowed as a missing legacy marker), now applied to the payload half.
 */
/**
 * List valid corpus names present on disk in `corpusDir()` without loading
 * any corpus payload, manifest, or file stats.
 */
export async function listCorpusNames(): Promise<string[]> {
  const dir = corpusDir();
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir);
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    if (entry.endsWith(".manifest.json")) continue;
    const name = entry.slice(0, -".json".length);
    if (!NAME_RX.test(name)) continue;
    names.push(name);
  }
  return names;
}

const CORPUS_LIST_CONCURRENCY = 8;
const CORPUS_HEADER_FAST_MIN_BYTES = 32 * 1024;
const CORPUS_HEADER_MAX_PREFIX_BYTES = 128 * 1024;

interface CorpusHeaderSummary {
  name: string;
  model_version: string;
  indexed_at: string;
  stats: {
    documents: number;
    chunks: number;
    total_chars: number;
  };
}

function validateCorpusHeaderFields(
  name: string,
  filePath: string,
  parsed: Partial<CorpusFile> & { schema_version?: number },
): CorpusHeaderSummary {
  const hint = `Re-index to rewrite: ollama_corpus_index({ name: "${name}", paths: [<your source paths>] }). The file is corrupt or truncated.`;
  const found = parsed.schema_version;
  if (found !== CORPUS_SCHEMA_VERSION) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is at schema v${found ?? "unknown"}; this build expects v${CORPUS_SCHEMA_VERSION}. File: ${filePath}`,
      `Re-index to upgrade in place: ollama_corpus_index({ name: "${name}", paths: [<your source paths>] }). No migration is performed — the re-index rewrites ${filePath} with the current schema.`,
      false,
    );
  }
  const writtenBy = parsed.schema_version_written_by;
  if (typeof writtenBy === "string" && compareVersions(writtenBy, SCHEMA_WRITER_VERSION) > 0) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" was written by v${writtenBy}; this build is v${SCHEMA_WRITER_VERSION} and refuses to downgrade. File: ${filePath}`,
      `Upgrade ollama-intern-mcp to v${writtenBy} or newer, or re-index after downgrading the package deliberately.`,
      false,
    );
  }
  if (typeof parsed.name !== "string" || parsed.name.length === 0) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is missing a name. File: ${filePath}`,
      hint,
      false,
    );
  }
  if (typeof parsed.model_version !== "string" || parsed.model_version.length === 0) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is missing model_version. File: ${filePath}`,
      hint,
      false,
    );
  }
  if (!Number.isFinite(parsed.chunk_chars) || !Number.isFinite(parsed.chunk_overlap)) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" has invalid chunk_chars/chunk_overlap. File: ${filePath}`,
      hint,
      false,
    );
  }
  const stats = parsed.stats;
  if (
    stats === null ||
    typeof stats !== "object" ||
    Array.isArray(stats) ||
    !Number.isFinite(stats.documents) ||
    !Number.isFinite(stats.chunks) ||
    !Number.isFinite(stats.total_chars)
  ) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is missing stats. File: ${filePath}`,
      hint,
      false,
    );
  }
  if (parsed.titles === null || typeof parsed.titles !== "object" || Array.isArray(parsed.titles)) {
    throw new InternError(
      "SCHEMA_INVALID",
      `Corpus "${name}" is missing titles. File: ${filePath}`,
      hint,
      false,
    );
  }
  return {
    name: parsed.name,
    model_version: parsed.model_version,
    indexed_at: typeof parsed.indexed_at === "string" ? parsed.indexed_at : "",
    stats: {
      documents: stats.documents,
      chunks: stats.chunks,
      total_chars: stats.total_chars,
    },
  };
}

/**
 * Read only the metadata header of a corpus for `listCorporaDetailed` without
 * allocating/parsing/freezing full chunk vectors or evicting active search
 * corpora from the 16-entry `corpusCache` LRU.
 */
async function readCorpusHeaderForListing(
  name: string,
): Promise<{ header: CorpusHeaderSummary; size: number } | null> {
  assertValidCorpusName(name);
  const path = corpusPath(name);
  let resolvedPath: string;
  try {
    resolvedPath = await realpath(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const canonicalPath = canonicalFsPath(resolvedPath);

  let fh;
  try {
    fh = await open(resolvedPath, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  try {
    const st = await fh.stat();
    const cached = corpusCache.get(canonicalPath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return {
        header: {
          name: cached.corpus.name,
          model_version: cached.corpus.model_version,
          indexed_at: cached.corpus.indexed_at,
          stats: cached.corpus.stats,
        },
        size: st.size,
      };
    }

    // Fast path for large standard-layout corpora: read prefix up to `"chunks":[`
    // and verify the file tail closes cleanly (`]}`) so we avoid parsing megabytes
    // of float vectors just to render 6 summary fields.
    if (st.size >= CORPUS_HEADER_FAST_MIN_BYTES) {
      const prefixBytes = Math.min(st.size, CORPUS_HEADER_MAX_PREFIX_BYTES);
      const prefixBuf = Buffer.allocUnsafe(prefixBytes);
      let readOff = 0;
      while (readOff < prefixBytes) {
        const { bytesRead } = await fh.read(prefixBuf, readOff, prefixBytes - readOff, readOff);
        if (bytesRead <= 0) break;
        readOff += bytesRead;
      }
      const prefix = prefixBuf.subarray(0, readOff).toString("utf8");
      const chunksMarker = prefix.indexOf(',"chunks":[');
      if (chunksMarker > 0) {
        const tailSize = Math.min(64, st.size);
        const tailBuf = Buffer.allocUnsafe(tailSize);
        const { bytesRead: tailRead } = await fh.read(
          tailBuf,
          0,
          tailSize,
          st.size - tailSize,
        );
        const tail = tailBuf.subarray(0, tailRead).toString("utf8").trimEnd();
        if (tail.endsWith("]}")) {
          const syntheticHeaderJson = `${prefix.slice(0, chunksMarker)}}`;
          try {
            const parsedHeader = JSON.parse(syntheticHeaderJson) as Partial<CorpusFile> & {
              schema_version?: number;
            };
            const header = validateCorpusHeaderFields(name, path, parsedHeader);
            return { header, size: st.size };
          } catch (err) {
            if (err instanceof InternError) throw err;
            // Prefix parse failed (e.g., `"chunks":[` inside a title string) -> fall back to full parse.
          }
        }
      }
    }

    // Full validation fallback for small/non-standard/corrupt files (still without
    // polluting or evicting the active-search `corpusCache`).
    const raw = await fh.readFile("utf8");
    let parsed: Partial<CorpusFile> & { schema_version?: number };
    try {
      parsed = JSON.parse(raw) as Partial<CorpusFile> & { schema_version?: number };
    } catch {
      throw new InternError(
        "SCHEMA_INVALID",
        `Corpus "${name}" is not valid JSON. File: ${path}`,
        `Re-index to rewrite: ollama_corpus_index({ name: "${name}", paths: [<your source paths>] }). The file is corrupt or truncated.`,
        false,
      );
    }
    const header = validateCorpusHeaderFields(name, path, parsed);
    validateCorpusShape(name, path, parsed);
    return { header, size: st.size };
  } finally {
    await fh.close();
  }
}

export async function listCorporaDetailed(): Promise<CorpusListing> {
  const dir = corpusDir();
  if (!existsSync(dir)) return { summaries: [], skipped: [] };
  const names = await listCorpusNames();
  const summaries: CorpusSummary[] = [];
  const skipped: CorpusSkip[] = [];

  let nextIdx = 0;
  const workerCount = Math.min(CORPUS_LIST_CONCURRENCY, Math.max(1, names.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= names.length) return;
        const name = names[idx]!;
        try {
          const [loaded, manifestOutcome] = await Promise.all([
            readCorpusHeaderForListing(name),
            loadManifest(name).then(
              (manifest) => ({ manifest, manifestInvalid: false as const }),
              (err) => {
                // SCHEMA_INVALID is a rejected sibling, not a missing legacy
                // marker. Swallowing it as null made corpus_list look unmarked.
                if (err instanceof InternError && err.code === "SCHEMA_INVALID") {
                  // eslint-disable-next-line no-console
                  console.error(
                    `[corpus:list] invalid manifest name=${name} reason=${err.code}: ${err.message}. Re-index with ollama_corpus_index({ name: "${name}", paths: [...] }) to rewrite the sibling. Listed write_complete:false so this is not confused with a legacy unmarked manifest.`,
                  );
                  return { manifest: null, manifestInvalid: true as const };
                }
                throw err;
              },
            ),
          ]);
          if (!loaded) continue;
          const { header, size } = loaded;
          const { manifest, manifestInvalid } = manifestOutcome;
          const failedCount = manifest?.failed_paths?.length ?? 0;
          const writeComplete = manifestInvalid
            ? false
            : manifest == null
              ? undefined
              : typeof manifest.completed_at === "string" && manifest.completed_at.length > 0;
          summaries.push({
            name: header.name,
            model_version: header.model_version,
            indexed_at: header.indexed_at,
            documents: header.stats.documents,
            chunks: header.stats.chunks,
            total_chars: header.stats.total_chars,
            bytes_on_disk: size,
            ...(failedCount > 0 ? { failed_path_count: failedCount } : {}),
            ...(writeComplete === undefined ? {} : { write_complete: writeComplete }),
          });
        } catch (err) {
          const shape = toErrorShape(err);
          const hint = `${shape.hint} Re-index to rewrite it: ollama_corpus_index({ name: "${name}", paths: [...] }).`;
          skipped.push({ name, code: shape.code, message: shape.message, hint });
          // eslint-disable-next-line no-console
          console.error(
            `[corpus:list] skip name=${name} reason=${shape.code}: ${shape.message} ${hint}`,
          );
        }
      }
    }),
  );

  summaries.sort((a, b) => a.name.localeCompare(b.name));
  skipped.sort((a, b) => a.name.localeCompare(b.name));
  return { summaries, skipped };
}

/**
 * Summaries only — the historical shape, kept so existing call sites keep
 * compiling. Anything that renders a corpus inventory to a human should
 * call `listCorporaDetailed` instead and surface `skipped`; dropping it on
 * the floor here is the behavior that hid unreadable corpora in the first
 * place.
 */
export async function listCorpora(): Promise<CorpusSummary[]> {
  return (await listCorporaDetailed()).summaries;
}

/**
 * Fast stale-detection primitive.
 *
 * Compares each manifest-declared path's current stat.mtime against the
 * mtime stored in the corpus's chunks. Returns as soon as any drift is
 * found — does NOT re-read file contents or re-hash, so it's cheap enough
 * for callers to poll before deciding whether to pay the full refresh
 * cost.
 *
 * Reasons:
 *   - "no_corpus"   — corpus JSON missing
 *   - "no_manifest" — manifest JSON missing
 *   - "path_missing:<path>"  — manifest declares a path that isn't on disk
 *   - "path_added:<path>"    — manifest declares a path the corpus has never seen
 *   - "path_removed:<path>"  — corpus has a path the manifest no longer lists
 *   - "mtime_drift:<path>"   — file's mtime is later than the corpus record
 */
export async function isCorpusStale(
  name: string,
): Promise<{ stale: boolean; reason?: string }> {
  assertValidCorpusName(name);
  let corpus: CorpusFile | null = null;
  try {
    corpus = await loadCorpus(name);
  } catch {
    // A schema-invalid corpus IS stale (re-index needed).
    return { stale: true, reason: "no_corpus" };
  }
  if (!corpus) return { stale: true, reason: "no_corpus" };

  const manifest = await loadManifest(name).catch(() => null);
  if (!manifest) return { stale: true, reason: "no_manifest" };

  // Build a map path → latest stored mtime from chunks.
  const storedMtimeByPath = new Map<string, number>();
  for (const c of corpus.chunks) {
    const t = Date.parse(c.file_mtime);
    if (Number.isNaN(t)) continue;
    const key = canonicalFsPath(c.path);
    const prev = storedMtimeByPath.get(key);
    if (prev === undefined || t > prev) storedMtimeByPath.set(key, t);
  }

  const manifestSet = new Set(manifest.paths.map(canonicalFsPath));
  // Paths in corpus that are no longer declared by the manifest.
  for (const p of storedMtimeByPath.keys()) {
    if (!manifestSet.has(p)) return { stale: true, reason: `path_removed:${p}` };
  }

  for (const p of manifest.paths) {
    const key = canonicalFsPath(p);
    let currentMtime: number;
    try {
      const st = await stat(p);
      currentMtime = st.mtimeMs;
    } catch {
      return { stale: true, reason: `path_missing:${p}` };
    }
    const stored = storedMtimeByPath.get(key);
    if (stored === undefined) return { stale: true, reason: `path_added:${p}` };
    // Only flag when current is strictly later — allow clock skew that
    // happens to produce an earlier mtime (e.g. touch to an older date).
    if (currentMtime > stored + 1) return { stale: true, reason: `mtime_drift:${p}` };
  }
  return { stale: false };
}
