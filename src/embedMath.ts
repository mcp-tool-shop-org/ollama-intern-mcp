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
 * Status code per vector in a {@link NormalizedVectorIndex}.
 *   0 = zero-norm (cosine similarity is 0)
 *   1 = normalized finite unit vector
 *   2 = contains non-finite value (cosine similarity is NaN)
 */
const VEC_ZERO = 0;
const VEC_OK = 1;
const VEC_NON_FINITE = 2;

export interface NormalizedVectorIndex {
  dim: number;
  count: number;
  /** Flat row-major buffer of unit-normalized vectors (`count * dim`). */
  data: Float32Array;
  /** Per-row validity tag (`VEC_ZERO` | `VEC_OK` | `VEC_NON_FINITE`). */
  status: Uint8Array;
  /** Present only when input vectors had mixed dimensions (preserves mismatch error). */
  dims?: Int32Array;
}

function throwDimensionMismatch(queryLen: number, corpusLen: number): never {
  throw new InternError(
    "EMBED_DIMENSION_MISMATCH",
    `Cosine dimension mismatch: query vector is ${queryLen}d, corpus vector is ${corpusLen}d.`,
    "Mixed embed models in one corpus. Re-index (ollama_corpus_index) under the active embed model, or check for silent :latest drift via ollama_corpus_refresh.",
    false,
  );
}

function normalizeIntoFloat32(
  vec: readonly number[],
  target: Float32Array,
  offset: number,
): 0 | 1 | 2 {
  const len = vec.length;
  if (len === 0) return VEC_ZERO;
  let maxAbs = 0;
  for (let i = 0; i < len; i++) {
    const abs = Math.abs(vec[i]);
    if (!Number.isFinite(abs)) return VEC_NON_FINITE;
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs === 0) return VEC_ZERO;

  let normSq = 0;
  for (let i = 0; i < len; i++) {
    const s = vec[i] / maxAbs;
    normSq += s * s;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0) return VEC_ZERO;
  const inv = 1 / (maxAbs * norm);
  if (Number.isFinite(inv) && inv !== 0) {
    for (let i = 0; i < len; i++) {
      target[offset + i] = vec[i] * inv;
    }
  } else {
    // Extreme magnitude (e.g. 1e200 or 1e-200) where maxAbs * norm overflows/underflows.
    for (let i = 0; i < len; i++) {
      target[offset + i] = vec[i] / maxAbs / norm;
    }
  }
  return VEC_OK;
}

/**
 * Pre-normalize a list of dense vectors into a contiguous Float32Array matrix
 * so repeated dense cosine searches run in a single cache-friendly dot-product pass.
 */
export function buildNormalizedVectors(
  vectors: ReadonlyArray<readonly number[]>,
): NormalizedVectorIndex {
  const count = vectors.length;
  if (count === 0) {
    return {
      dim: 0,
      count: 0,
      data: new Float32Array(0),
      status: new Uint8Array(0),
    };
  }
  const dim = vectors[0].length;
  let mixedDims = false;
  for (let i = 1; i < count; i++) {
    if (vectors[i].length !== dim) {
      mixedDims = true;
      break;
    }
  }
  if (mixedDims) {
    const dims = new Int32Array(count);
    for (let i = 0; i < count; i++) dims[i] = vectors[i].length;
    return {
      dim,
      count,
      data: new Float32Array(0),
      status: new Uint8Array(count),
      dims,
    };
  }

  const data = new Float32Array(count * dim);
  const status = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    status[i] = normalizeIntoFloat32(vectors[i], data, i * dim);
  }
  return { dim, count, data, status };
}

/**
 * Rank items against a query vector using a pre-normalized Float32Array index.
 * Runs one pass over the query vector and one contiguous dot-product pass per row.
 */
export function rankByPreNormalized<T>(
  queryVec: readonly number[],
  index: NormalizedVectorIndex,
  items: readonly T[],
): RankedCandidate<T>[] {
  const { dim, count, data, status, dims } = index;
  if (dims) {
    for (let i = 0; i < count; i++) {
      if (queryVec.length !== dims[i]) {
        throwDimensionMismatch(queryVec.length, dims[i]);
      }
    }
  }
  if (count === 0) return [];
  if (queryVec.length !== dim) {
    throwDimensionMismatch(queryVec.length, dim);
  }

  const ranked = new Array<RankedCandidate<T>>(count);
  if (dim === 0) {
    for (let i = 0; i < count; i++) {
      ranked[i] = { item: items[i], score: 0, originalIndex: i };
    }
    return ranked;
  }

  const q = new Float32Array(dim);
  const qStatus = normalizeIntoFloat32(queryVec, q, 0);

  if (qStatus === VEC_NON_FINITE) {
    for (let i = 0; i < count; i++) {
      ranked[i] = { item: items[i], score: NaN, originalIndex: i };
    }
  } else if (qStatus === VEC_ZERO) {
    for (let i = 0; i < count; i++) {
      ranked[i] = {
        item: items[i],
        score: status[i] === VEC_NON_FINITE ? NaN : 0,
        originalIndex: i,
      };
    }
  } else {
    for (let i = 0; i < count; i++) {
      const st = status[i];
      let score: number;
      if (st === VEC_OK) {
        let dot = 0;
        const offset = i * dim;
        for (let j = 0; j < dim; j++) {
          dot += q[j] * data[offset + j];
        }
        score = dot > 1 ? 1 : dot < -1 ? -1 : dot;
      } else if (st === VEC_ZERO) {
        score = 0;
      } else {
        score = NaN;
      }
      ranked[i] = { item: items[i], score, originalIndex: i };
    }
  }

  ranked.sort((a, b) => (b.score - a.score) || (a.originalIndex - b.originalIndex));
  return ranked;
}

/**
 * Rank candidates by cosine similarity to queryVec, descending.
 * Ties break on original input index so the output is deterministic.
 */
export function rankByCosine<T>(
  queryVec: number[],
  candidates: Array<{ item: T; vec: number[] }>,
): RankedCandidate<T>[] {
  if (candidates.length === 0) return [];
  const index = buildNormalizedVectors(candidates.map((c) => c.vec));
  if (index.dims) {
    const ranked: RankedCandidate<T>[] = candidates.map((c, i) => ({
      item: c.item,
      score: cosine(queryVec, c.vec),
      originalIndex: i,
    }));
    ranked.sort((a, b) => (b.score - a.score) || (a.originalIndex - b.originalIndex));
    return ranked;
  }
  const ranked = rankByPreNormalized(
    queryVec,
    index,
    candidates.map((c) => c.item),
  );
  return ranked;
}
