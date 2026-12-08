/**
 * Minimal vector math for concept-search mode. Stdlib only.
 *
 * `cosine(a, b)` returns a similarity in [-1, 1] (higher = more similar).
 * `rank` returns descending by score and stable by input order on ties.
 *
 * Length mismatch is a HARD ERROR, not a silent 0: two vectors with
 * different dimensions can only come from mixed embed models (e.g. silent
 * `:latest` drift, or a custom-named local model that changed dimensions
 * under the same alias). A 0 return would silently return zero hits
 * instead of surfacing the drift.
 */

import { InternError } from "./errors.js";

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new InternError(
      "EMBED_DIMENSION_MISMATCH",
      `Cosine dimension mismatch: query vector is ${a.length}d, corpus vector is ${b.length}d.`,
      "Mixed embed models in one corpus. Re-index (ollama_corpus_index) under the active embed model, or check for silent :latest drift via ollama_corpus_refresh.",
      false,
    );
  }
  if (a.length === 0) return 0;
  // Rescale each vector by its max absolute component so large finite
  // components (e.g. 1e200) never overflow dot/norm to NaN and tiny
  // subnormals never underflow to 0.
  let maxA = 0;
  let maxB = 0;
  for (let i = 0; i < a.length; i++) {
    const absA = Math.abs(a[i]);
    const absB = Math.abs(b[i]);
    if (!Number.isFinite(absA) || !Number.isFinite(absB)) return NaN;
    if (absA > maxA) maxA = absA;
    if (absB > maxB) maxB = absB;
  }
  if (maxA === 0 || maxB === 0) return 0;

  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i] / maxA;
    const sb = b[i] / maxB;
    dot += sa * sb;
    na += sa * sa;
    nb += sb * sb;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  if (denom === 0) return 0;
  const raw = dot / denom;
  return Math.max(-1, Math.min(1, raw));
}

export interface RankedCandidate<T> {
  item: T;
  score: number;
  /** Input-order index for stable sorting. */
  originalIndex: number;
}

/**
 * Rank candidates by cosine similarity to queryVec, descending.
 * Ties break on original input index so the output is deterministic.
 */
export function rankByCosine<T>(
  queryVec: number[],
  candidates: Array<{ item: T; vec: number[] }>,
): RankedCandidate<T>[] {
  const ranked: RankedCandidate<T>[] = candidates.map((c, i) => ({
    item: c.item,
    score: cosine(queryVec, c.vec),
    originalIndex: i,
  }));
  ranked.sort((a, b) => (b.score - a.score) || (a.originalIndex - b.originalIndex));
  return ranked;
}
