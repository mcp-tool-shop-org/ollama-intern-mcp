import { describe, it, expect } from "vitest";
import {
  buildNormalizedVectors,
  cosine,
  rankByCosine,
  rankByPreNormalized,
} from "../src/embedMath.js";
import { InternError } from "../src/errors.js";

describe("cosine", () => {
  it("returns 1 for identical vectors", () => {
    expect(cosine([1, 2, 3], [1, 2, 3])).toBeCloseTo(1);
  });

  it("returns -1 for opposite vectors", () => {
    expect(cosine([1, 2, 3], [-1, -2, -3])).toBeCloseTo(-1);
  });

  it("returns 0 for orthogonal vectors", () => {
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
  });

  it("throws EMBED_DIMENSION_MISMATCH on length mismatch (catches :latest drift, mixed-model corpora)", () => {
    let caught: InternError | undefined;
    try {
      cosine([1, 2], [1, 2, 3]);
    } catch (err) {
      caught = err as InternError;
    }
    expect(caught).toBeInstanceOf(InternError);
    expect(caught!.code).toBe("EMBED_DIMENSION_MISMATCH");
    // Dimensions appear in the message so the operator can see both sides.
    expect(caught!.message).toContain("2d");
    expect(caught!.message).toContain("3d");
    expect(caught!.hint).toContain("Re-index");
    expect(caught!.retryable).toBe(false);
  });

  it("returns 0 for empty vectors (both sides zero-length)", () => {
    expect(cosine([], [])).toBe(0);
  });

  it("handles extreme-magnitude finite vectors without NaN overflow", () => {
    expect(cosine([1e200, 1e200], [1e200, 1e200])).toBeCloseTo(1);
    expect(cosine([1e-200, 0], [1e-200, 0])).toBeCloseTo(1);
  });
});

describe("rankByCosine", () => {
  it("sorts descending by similarity to the query", () => {
    const ranked = rankByCosine(
      [1, 0],
      [
        { item: "opposite", vec: [-1, 0] },
        { item: "same", vec: [1, 0] },
        { item: "orthogonal", vec: [0, 1] },
      ],
    );
    expect(ranked[0].item).toBe("same");
    expect(ranked[1].item).toBe("orthogonal");
    expect(ranked[2].item).toBe("opposite");
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
    expect(ranked[1].score).toBeGreaterThan(ranked[2].score);
  });

  it("breaks ties by original index (stable, deterministic)", () => {
    const ranked = rankByCosine(
      [1, 0],
      [
        { item: "a", vec: [1, 0] },
        { item: "b", vec: [1, 0] },
        { item: "c", vec: [1, 0] },
      ],
    );
    expect(ranked.map((r) => r.item)).toEqual(["a", "b", "c"]);
  });

  it("preserves original index on the RankedCandidate", () => {
    const ranked = rankByCosine(
      [1, 0],
      [
        { item: "first", vec: [0, 1] },
        { item: "second", vec: [1, 0] },
      ],
    );
    expect(ranked[0].item).toBe("second");
    expect(ranked[0].originalIndex).toBe(1);
  });
});

describe("buildNormalizedVectors + rankByPreNormalized", () => {
  it("matches cosine/rankByCosine parity on frozen arrays, zero vectors, non-finite values, and extreme magnitudes", () => {
    const items = ["a", "b", "c", "d", "e"];
    const vecs = items.map((_, i) =>
      Object.freeze(
        i === 0
          ? [1e200, 1e200, 0]
          : i === 1
            ? [0, 0, 0]
            : i === 2
              ? [1, 2, 3]
              : i === 3
                ? [-1, -2, -3]
                : [1e-200, 0, 0],
      ),
    );
    const index = buildNormalizedVectors(vecs);
    expect(index.dims).toBeUndefined();
    expect(index.data).toBeInstanceOf(Float32Array);

    const query = Object.freeze([1, 2, 3]);
    const preRanked = rankByPreNormalized(query, index, items);
    const directRanked = rankByCosine(
      [...query],
      items.map((item, i) => ({ item, vec: [...vecs[i]] })),
    );
    expect(preRanked.map((r) => r.item)).toEqual(directRanked.map((r) => r.item));
    for (let i = 0; i < preRanked.length; i++) {
      expect(preRanked[i].score).toBeCloseTo(directRanked[i].score, 5);
    }

    // Zero query vector produces 0 scores (or NaN if candidate is non-finite).
    const zeroQuery = rankByPreNormalized([0, 0, 0], index, items);
    for (const r of zeroQuery) expect(r.score).toBe(0);

    // Non-finite query vector produces NaN scores.
    const nanQuery = rankByPreNormalized([NaN, 1, 2], index, items);
    for (const r of nanQuery) expect(Number.isNaN(r.score)).toBe(true);
  });

  it("throws EMBED_DIMENSION_MISMATCH for query mismatch and mixed-dimension indices", () => {
    const uniform = buildNormalizedVectors([
      [1, 0],
      [0, 1],
    ]);
    expect(() => rankByPreNormalized([1, 0, 0], uniform, ["a", "b"])).toThrow(InternError);

    const mixed = buildNormalizedVectors([
      [1, 0],
      [1, 0, 0],
    ]);
    expect(mixed.dims).toBeInstanceOf(Int32Array);
    expect(() => rankByPreNormalized([1, 0], mixed, ["a", "b"])).toThrow(InternError);
  });

  it("handles empty corpus and zero-dim vectors cleanly", () => {
    const empty = buildNormalizedVectors([]);
    expect(rankByPreNormalized([1, 0], empty, [])).toEqual([]);

    const zeroDim = buildNormalizedVectors([[], []]);
    const res = rankByPreNormalized([], zeroDim, ["x", "y"]);
    expect(res.map((r) => r.score)).toEqual([0, 0]);
  });
});
