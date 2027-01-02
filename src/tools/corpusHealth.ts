/**
 * ollama_corpus_health — dedicated health summary for indexed corpora.
 *
 * No Ollama call. Superset of ollama_corpus_list: every entry IS a
 * CorpusSummary (same keys, same spellings — the type extends it, so a
 * caller can swap list for health without touching a field name) PLUS
 * staleness age (days since indexed_at), the drift fields from the
 * manifest (resolved tag + within-refresh drift), and a warnings[] per
 * corpus. In `detailed: true` mode adds per-file mtime + staleness days so
 * callers can pinpoint which source file triggered a stale flag without
 * re-running corpus_refresh.
 *
 * Use this when you want "is my corpus set healthy?" as a single call.
 */

import { z } from "zod";
import { stat } from "node:fs/promises";
import type { Envelope } from "../envelope.js";
import { buildEnvelope } from "../envelope.js";
import { callEvent } from "../observability.js";
import {
  listCorpusNames,
  loadCorpus,
  corpusPath,
  corpusDir,
  type CorpusFile,
  type CorpusSummary,
} from "../corpus/storage.js";
import { loadManifest, type CorpusManifest } from "../corpus/manifest.js";
import { InternError } from "../errors.js";
import type { RunContext } from "../runContext.js";

export const corpusHealthSchema = z.object({
  name: z
    .string()
    .min(1)
    .regex(/^[a-zA-Z0-9_-]+$/, "Corpus names must match [a-zA-Z0-9_-]+")
    .optional()
    .describe("Single corpus to report on. When omitted, reports health for every corpus on disk."),
  detailed: z
    .boolean()
    .optional()
    .describe("When true, each entry gets a per-file list with mtime + staleness_days. Default false — cheaper."),
});

export type CorpusHealthInput = z.infer<typeof corpusHealthSchema>;

export interface CorpusHealthFileDetail {
  path: string;
  /** File's current mtime on disk (ISO string). null if the file can't be stat'd. */
  mtime: string | null;
  /** Number of chunks the corpus currently stores for this path. */
  chunk_count: number;
  /**
   * Whole-day-rounded age since mtime; null when mtime is null. Same
   * spelling as the entry-level `staleness_days` on purpose — one concept,
   * one key, so a health table's rolled-up row and its per-file rows read
   * the same column.
   */
  staleness_days: number | null;
}

/**
 * Extends CorpusSummary rather than restating it, so the "superset of
 * corpus_list" promise is enforced by the compiler instead of by prose. A
 * key renamed on CorpusSummary breaks this build; a key renamed HERE can't
 * happen. `failed_path_count` and `write_complete` keep the base's
 * omit-when-zero / omit-when-unknown semantics for the same reason.
 */
export interface CorpusHealthEntry extends CorpusSummary {
  /** Days since indexed_at — a coarse freshness hint; does NOT mean drift. */
  staleness_days: number;
  /** Resolved tag captured at last index (e.g. "nomic-embed-text:latest"). null when unknown. */
  embed_model_resolved: string | null;
  /** True when the manifest records within-refresh :latest drift (an index saw >1 distinct resolved tag). */
  drift_detected: boolean;
  /** Populated only when drift_detected is true. */
  drift_within_refresh?: string[];
  /** Plain-English health notes — callers should read these. */
  warnings: string[];
  /** Only populated when `detailed: true`. */
  paths?: CorpusHealthFileDetail[];
  /** True when corpus_amend has mutated this corpus since the last index/refresh. */
  has_amended_content: boolean;
}

export interface CorpusHealthResult {
  corpora: CorpusHealthEntry[];
  corpus_dir: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const HEALTH_CORPUS_CONCURRENCY = 8;
const HEALTH_STAT_CONCURRENCY = 16;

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

function staleDays(fromIso: string | null, nowMs: number): number | null {
  if (!fromIso) return null;
  const t = Date.parse(fromIso);
  if (Number.isNaN(t)) return null;
  const diff = nowMs - t;
  if (diff <= 0) return 0;
  return Math.floor(diff / MS_PER_DAY);
}

async function buildEntryFromLoaded(
  corpus: CorpusFile,
  manifest: CorpusManifest | null,
  bytes: number,
  detailed: boolean,
  nowMs: number,
): Promise<CorpusHealthEntry> {
  const warnings: string[] = [];
  const failedPathsCount = manifest?.failed_paths?.length ?? 0;
  const writeComplete =
    manifest == null
      ? undefined
      : typeof manifest.completed_at === "string" && manifest.completed_at.length > 0;

  if (writeComplete === false) {
    warnings.push(
      "Previous write was interrupted before the manifest finished. Run ollama_corpus_refresh to restore inter-file consistency.",
    );
  }
  if (failedPathsCount > 0) {
    warnings.push(
      `${failedPathsCount} path(s) failed during last index/refresh. After fixing the cause, run ollama_corpus_refresh({ retry_failed: true }).`,
    );
  }

  const driftWithin = manifest?.embed_model_resolved_drift_within_refresh;
  const driftDetected = Array.isArray(driftWithin) && driftWithin.length > 1;
  if (driftDetected) {
    warnings.push(
      `Embed model :latest drift observed within a single refresh — corpus contains vectors from multiple resolved tags (${driftWithin.join(", ")}). Re-index for a clean vector space.`,
    );
  }

  const amended = manifest?.has_amended_content === true;
  if (amended) {
    warnings.push(
      "Corpus has been mutated by ollama_corpus_amend since the last index/refresh. It no longer matches disk — callers must keep the source file(s) in sync manually or re-run ollama_corpus_refresh.",
    );
  }

  const staleness = staleDays(corpus.indexed_at, nowMs) ?? 0;

  // CorpusSummary keys first, in listCorpora's own order and with its
  // omit-when-zero / omit-when-unknown rules, then the health-only extras.
  const entry: CorpusHealthEntry = {
    name: corpus.name,
    model_version: corpus.model_version,
    indexed_at: corpus.indexed_at,
    documents: corpus.stats.documents,
    chunks: corpus.stats.chunks,
    total_chars: corpus.stats.total_chars,
    bytes_on_disk: bytes,
    ...(failedPathsCount > 0 ? { failed_path_count: failedPathsCount } : {}),
    ...(writeComplete === undefined ? {} : { write_complete: writeComplete }),
    staleness_days: staleness,
    embed_model_resolved: manifest?.embed_model_resolved ?? null,
    drift_detected: driftDetected,
    ...(driftDetected ? { drift_within_refresh: driftWithin } : {}),
    warnings,
    has_amended_content: amended,
  };

  if (detailed) {
    // Gather per-path chunk counts from the corpus file itself (chunk_count).
    // Pair with a current-disk stat (bounded concurrency) for mtime +
    // staleness_days. Files we can't stat report mtime:null, staleness_days:null.
    const chunkCountByPath = new Map<string, number>();
    for (const c of corpus.chunks) {
      chunkCountByPath.set(c.path, (chunkCountByPath.get(c.path) ?? 0) + 1);
    }
    const pathPairs = [...chunkCountByPath.entries()];
    const paths = await mapWithConcurrency(
      pathPairs,
      HEALTH_STAT_CONCURRENCY,
      async ([path, chunk_count]): Promise<CorpusHealthFileDetail> => {
        let mtime: string | null = null;
        let stale: number | null = null;
        try {
          const st = await stat(path);
          mtime = st.mtime.toISOString();
          stale = staleDays(mtime, nowMs);
        } catch {
          // missing / unreadable → null mtime. Caller can decide whether to
          // retry_failed or ignore. No throw — this is a health tool.
        }
        return { path, mtime, chunk_count, staleness_days: stale };
      },
    );
    paths.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    entry.paths = paths;
  }

  return entry;
}

async function loadAndBuildEntry(
  name: string,
  detailed: boolean,
  nowMs: number,
): Promise<CorpusHealthEntry | null> {
  // Load corpus, manifest, and file size ONCE in parallel; a corpus that
  // can't load is skipped silently in all-corpora mode.
  const [corpus, manifest, st] = await Promise.all([
    loadCorpus(name).catch(() => null),
    loadManifest(name).catch(() => null),
    stat(corpusPath(name)).catch(() => null),
  ]);
  if (!corpus) return null;
  return buildEntryFromLoaded(corpus, manifest, st?.size ?? 0, detailed, nowMs);
}

export async function handleCorpusHealth(
  input: CorpusHealthInput,
  ctx: RunContext,
): Promise<Envelope<CorpusHealthResult>> {
  const startedAt = Date.now();
  const detailed = input.detailed === true;
  const nowMs = Date.now();

  let entries: CorpusHealthEntry[];
  if (input.name) {
    // Single-name mode: load corpus, manifest, and stat ONCE in parallel;
    // fail loud if the named corpus doesn't exist.
    const [corpus, manifest, st] = await Promise.all([
      loadCorpus(input.name).catch(() => null),
      loadManifest(input.name).catch(() => null),
      stat(corpusPath(input.name)).catch(() => null),
    ]);
    if (!corpus) {
      throw new InternError(
        "SCHEMA_INVALID",
        `Corpus "${input.name}" does not exist.`,
        `Call ollama_corpus_list (or ollama_corpus_health with no args) to see what's on disk. Build it first with ollama_corpus_index({ name: "${input.name}", paths: [...] }).`,
        false,
      );
    }
    entries = [await buildEntryFromLoaded(corpus, manifest, st?.size ?? 0, detailed, nowMs)];
  } else {
    // All-corpora mode: discover names from directory listing without loading
    // payloads twice, then load each corpus + manifest + stat once.
    const names = await listCorpusNames();
    const loaded = await mapWithConcurrency(
      names,
      HEALTH_CORPUS_CONCURRENCY,
      (n) => loadAndBuildEntry(n, detailed, nowMs),
    );
    entries = loaded.filter((e): e is CorpusHealthEntry => e !== null);
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  // Envelope-level warnings: summarize any corpus-level issue up front so
  // callers can scan one field. Detailed per-corpus notes still live on each
  // entry's warnings[].
  const envWarnings: string[] = [];
  const needsRefresh = entries.filter((e) => e.write_complete === false).map((e) => e.name);
  const withFailed = entries.filter((e) => (e.failed_path_count ?? 0) > 0).map((e) => e.name);
  const withDrift = entries.filter((e) => e.drift_detected).map((e) => e.name);
  const withAmend = entries.filter((e) => e.has_amended_content).map((e) => e.name);
  if (needsRefresh.length > 0) {
    envWarnings.push(
      `${needsRefresh.length} corpus/corpora need refresh (interrupted write): ${needsRefresh.join(", ")}.`,
    );
  }
  if (withFailed.length > 0) {
    envWarnings.push(
      `${withFailed.length} corpus/corpora have unresolved failed_paths: ${withFailed.join(", ")}.`,
    );
  }
  if (withDrift.length > 0) {
    envWarnings.push(
      `${withDrift.length} corpus/corpora show within-refresh :latest drift: ${withDrift.join(", ")}.`,
    );
  }
  if (withAmend.length > 0) {
    envWarnings.push(
      `${withAmend.length} corpus/corpora have amend-mutated content (no longer mirror disk): ${withAmend.join(", ")}.`,
    );
  }

  const envelope = buildEnvelope<CorpusHealthResult>({
    result: {
      corpora: entries,
      // The directory actually read from, not a display literal — an
      // unexpanded "~" is not a path any Windows shell or fs call resolves,
      // and doctor/artifact_prune already report resolved roots.
      corpus_dir: corpusDir(),
    },
    tier: "instant", // no model call; "instant" is the cheapest tier we report
    model: "",
    hardwareProfile: ctx.hardwareProfile,
    tokensIn: 0,
    tokensOut: 0,
    startedAt,
    residency: null,
    warnings: envWarnings.length > 0 ? envWarnings : undefined,
  });

  await ctx.logger.log(callEvent("ollama_corpus_health", envelope));
  return envelope;
}
