import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fc from "fast-check";
import { matchesProtectedPath, normalizePath, PROTECTED_PATHS } from "../src/protectedPaths.js";
import { checkWriteConfirm } from "../src/guardrails/writeConfirm.js";
import { assertSafeFilePath, batchProofCheckSchema } from "../src/tools/batchProofCheck.js";
import { chunk, chunkDocument, clampChunkGeometry } from "../src/corpus/chunker.js";
import { tokenize } from "../src/corpus/lexical.js";
import { applyFactBoost, maxFactBoost, rrfFuse, rrfMaxScore } from "../src/corpus/fusion.js";
import { cosine, rankByCosine } from "../src/embedMath.js";
import { applyConfidenceThreshold } from "../src/guardrails/confidence.js";
import { findBannedPhrases } from "../src/guardrails/bannedPhrases.js";
import { parseCitations, validateCitations } from "../src/guardrails/citations.js";
import { strictStringArray } from "../src/guardrails/stringifiedArrayGuard.js";
import { classifySchema } from "../src/tools/classify.js";
import { triageLogsSchema } from "../src/tools/triageLogs.js";
import { artifactPruneSchema } from "../src/tools/artifactPrune.js";
import { artifactExportToPathSchema } from "../src/tools/artifactExportToPath.js";
import { incidentPackSchema } from "../src/tools/packs/incidentPack.js";
import { corpusSearchSchema } from "../src/tools/corpusSearch.js";
import {
  normalizeCorpusQuery,
  sanitizePromptField,
  stripInjectionVectors,
} from "../src/tools/_helpers.js";
import {
  normalizeRefs,
  parseModelJsonObject,
  readObjectArray,
} from "../src/tools/briefs/common.js";
import { formatBytes } from "../src/format.js";
import { InternError } from "../src/errors.js";

describe("property-based fuzz suite (fast-check)", () => {
  describe("protectedPaths & writeConfirm", () => {
    let originalPlatform: NodeJS.Platform;

    beforeEach(() => {
      originalPlatform = process.platform;
    });

    afterEach(() => {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    });

    it("normalizePath never throws and is idempotent on arbitrary strings", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 120 }), (raw) => {
          const once = normalizePath(raw);
          const twice = normalizePath(once);
          expect(twice).toBe(once);
        }),
        { numRuns: 200 },
      );
    });

    it("win32 protected paths resist case, slash, dot/space, ADS, and drive-relative aliases", () => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      const dirRules = PROTECTED_PATHS.filter((r) => r.pattern.endsWith("/")).map((r) => r.pattern.slice(0, -1));
      const fileRules = PROTECTED_PATHS.filter((r) => !r.pattern.endsWith("/")).map((r) => r.pattern);

      fc.assert(
        fc.property(
          fc.constantFrom(...dirRules),
          fc.stringMatching(/^[a-zA-Z0-9_-]{1,12}\.md$/),
          fc.constantFrom("", ".", " "),
          fc.constantFrom("", "::$DATA", ":stream"),
          fc.constantFrom("", "C:", "C:/", "./", "sub/"),
          fc.boolean(),
          (dir, leaf, trail, ads, prefix, upper) => {
            const mutatedDir = upper ? dir.toUpperCase() : dir;
            const sep = upper ? "\\" : "/";
            const candidate = `${prefix}${mutatedDir}${trail}${sep}${leaf}${ads}`;
            expect(matchesProtectedPath(candidate).protected).toBe(true);
            expect(checkWriteConfirm({ target_path: candidate, confirm_write: false }).blocked).toBe(true);
          },
        ),
        { numRuns: 150 },
      );

      fc.assert(
        fc.property(
          fc.constantFrom(...fileRules),
          fc.constantFrom("", ".", " "),
          fc.constantFrom("", "::$DATA", ":hidden"),
          fc.constantFrom("", "C:", "C:/", "./", "nested/dir/"),
          fc.boolean(),
          (file, trail, ads, prefix, upper) => {
            const mutatedFile = upper ? file.toLowerCase() : file;
            const candidate = `${prefix}${mutatedFile}${trail}${ads}`;
            expect(matchesProtectedPath(candidate).protected).toBe(true);
            expect(checkWriteConfirm({ target_path: candidate, confirm_write: false }).blocked).toBe(true);
          },
        ),
        { numRuns: 150 },
      );
    });
  });

  describe("batchProofCheck path validation", () => {
    it("rejects leading dashes and shell metacharacters with InternError(SCHEMA_INVALID)", () => {
      const metaChar = fc.constantFrom("&", "|", ";", "^", '"', ">", "<", "`", "\r", "\n", "!", "%", "$");
      fc.assert(
        fc.property(
          fc.string({ maxLength: 20 }),
          metaChar,
          fc.string({ maxLength: 20 }),
          (pre, bad, post) => {
            const candidate = `${pre}${bad}${post}`;
            expect(() => assertSafeFilePath(candidate)).toThrow(InternError);
          },
        ),
        { numRuns: 150 },
      );

      fc.assert(
        fc.property(fc.string({ maxLength: 30 }), (tail) => {
          expect(() => assertSafeFilePath(`-${tail}`)).toThrow(InternError);
        }),
        { numRuns: 100 },
      );
    });

    it("accepts clean relative and nested file paths without metacharacters", () => {
      fc.assert(
        fc.property(
          fc.array(fc.stringMatching(/^[A-Za-z0-9_().\[\] -]{1,12}$/), { minLength: 1, maxLength: 4 }),
          (segs) => {
            fc.pre(!segs[0].startsWith("-") && segs[0].trim().length > 0);
            const path = segs.join("/");
            expect(() => assertSafeFilePath(path)).not.toThrow();
          },
        ),
        { numRuns: 150 },
      );
    });
  });

  describe("corpus chunker, lexical tokenizer, and RRF fusion", () => {
    it("clampChunkGeometry always enforces window >= 100 and 0 <= overlap <= floor(size/2)", () => {
      fc.assert(
        fc.property(fc.double(), fc.double(), (chunk_chars, chunk_overlap) => {
          const g = clampChunkGeometry({ chunk_chars, chunk_overlap });
          expect(Number.isFinite(g.chunk_chars)).toBe(true);
          expect(Number.isFinite(g.chunk_overlap)).toBe(true);
          expect(g.chunk_chars).toBeGreaterThanOrEqual(100);
          expect(g.chunk_overlap).toBeGreaterThanOrEqual(0);
          expect(g.chunk_overlap).toBeLessThanOrEqual(Math.floor(g.chunk_chars / 2));
        }),
        { numRuns: 200 },
      );
    });

    it("chunk() produces contiguous indices and byte-exact slices for any text", () => {
      fc.assert(
        fc.property(
          fc.string({ maxLength: 600 }),
          fc.integer({ min: 50, max: 300 }),
          fc.integer({ min: 0, max: 200 }),
          (text, size, overlap) => {
            const chunks = chunk(text, { chunk_chars: size, chunk_overlap: overlap });
            if (text.length === 0) {
              expect(chunks).toEqual([]);
              return;
            }
            expect(chunks.length).toBeGreaterThan(0);
            chunks.forEach((c, i) => {
              expect(c.index).toBe(i);
              expect(c.char_start).toBeGreaterThanOrEqual(0);
              expect(c.char_end).toBeLessThanOrEqual(text.length);
              expect(c.char_start).toBeLessThan(c.char_end);
              expect(text.slice(c.char_start, c.char_end)).toBe(c.text);
            });
            expect(chunks[0].char_start).toBe(0);
            expect(chunks[chunks.length - 1].char_end).toBe(text.length);
          },
        ),
        { numRuns: 150 },
      );
    });

    it("chunkDocument() preserves valid offsets and exact trimmed slice recovery on markdown inputs", () => {
      const mdLine = fc.oneof(
        fc.constant("---"),
        fc.constant("```ts"),
        fc.constant("~~~"),
        fc.constant("# Heading 1"),
        fc.constant("## Heading 2"),
        fc.constant("- list item"),
        fc.stringMatching(/^[a-zA-Z0-9 .,:-]{0,60}$/),
      );
      fc.assert(
        fc.property(
          fc.array(mdLine, { minLength: 0, maxLength: 25 }),
          fc.constantFrom("\n", "\r\n"),
          fc.integer({ min: 100, max: 250 }),
          (lines, sep, chunkChars) => {
            const doc = lines.join(sep);
            const res = chunkDocument(doc, { chunk_chars: chunkChars, chunk_overlap: 25 });
            res.chunks.forEach((c, idx) => {
              expect(c.index).toBe(idx);
              expect(c.char_start).toBeGreaterThanOrEqual(0);
              expect(c.char_end).toBeLessThanOrEqual(doc.length);
              expect(c.char_start).toBeLessThan(c.char_end);
              expect(c.text.length).toBeGreaterThan(0);
              expect(doc.slice(c.char_start, c.char_end).trim()).toBe(c.text.trim());
            });
          },
        ),
        { numRuns: 150 },
      );
    });

    it("tokenize() always emits lowercase ASCII alphanumeric non-empty tokens", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 200 }), (raw) => {
          const tokens = tokenize(raw);
          for (const t of tokens) {
            expect(t).toMatch(/^[a-z0-9]+$/);
          }
        }),
        { numRuns: 200 },
      );
    });

    it("rrfFuse() + applyFactBoost() remain finite and bounded by rrfMaxScore * maxFactBoost", () => {
      fc.assert(
        fc.property(
          fc.uniqueArray(fc.stringMatching(/^c[0-9]{1,3}$/), { minLength: 1, maxLength: 15 }),
          fc.uniqueArray(fc.stringMatching(/^c[0-9]{1,3}$/), { minLength: 0, maxLength: 15 }),
          fc.double({ min: 0.1, max: 5, noNaN: true, noDefaultInfinity: true }),
          fc.string({ maxLength: 30 }),
          (listA, listB, weightA, query) => {
            const lists = [
              { ranked: listA.map((chunkId, i) => ({ chunkId, rank: i + 1 })), weight: weightA },
              { ranked: listB.map((chunkId, i) => ({ chunkId, rank: i + 1 })), weight: 1 },
            ];
            const fused = rrfFuse(lists);
            const maxRrf = rrfMaxScore(lists);
            const chunkText = new Map<string, string>();
            for (const [id, score] of fused) {
              expect(Number.isFinite(score)).toBe(true);
              expect(score).toBeGreaterThan(0);
              expect(score).toBeLessThanOrEqual(maxRrf + 1e-12);
              chunkText.set(id, `chunk ${id} ${query.slice(0, 5)}`);
            }
            const scored = [...fused.entries()].map(([chunkId, score]) => ({ chunkId, score }));
            const boosted = applyFactBoost(scored, { query, chunkText });
            const maxBoost = maxFactBoost();
            expect(boosted.length).toBe(scored.length);
            for (const b of boosted) {
              expect(Number.isFinite(b.score)).toBe(true);
              expect(b.score).toBeLessThanOrEqual(maxRrf * maxBoost + 1e-12);
            }
          },
        ),
        { numRuns: 150 },
      );
    });
  });

  describe("embedMath vector invariants", () => {
    it("cosine is symmetric and bounded in [-1, 1] for equal-length finite vectors (including extreme magnitudes)", () => {
      fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 16 }).chain((dim) =>
            fc.tuple(
              fc.array(fc.double({ min: -1e200, max: 1e200, noNaN: true, noDefaultInfinity: true }), {
                minLength: dim,
                maxLength: dim,
              }),
              fc.array(fc.double({ min: -1e200, max: 1e200, noNaN: true, noDefaultInfinity: true }), {
                minLength: dim,
                maxLength: dim,
              }),
            ),
          ),
          ([a, b]) => {
            const ab = cosine(a, b);
            const ba = cosine(b, a);
            expect(Number.isFinite(ab)).toBe(true);
            expect(ab).toBeCloseTo(ba, 12);
            expect(ab).toBeGreaterThanOrEqual(-1 - 1e-12);
            expect(ab).toBeLessThanOrEqual(1 + 1e-12);
          },
        ),
        { numRuns: 150 },
      );
    });

    it("cosine throws EMBED_DIMENSION_MISMATCH whenever vector lengths differ", () => {
      fc.assert(
        fc.property(
          fc.array(fc.double({ min: -10, max: 10, noNaN: true }), { minLength: 0, maxLength: 10 }),
          fc.array(fc.double({ min: -10, max: 10, noNaN: true }), { minLength: 0, maxLength: 10 }),
          (a, b) => {
            fc.pre(a.length !== b.length);
            expect(() => cosine(a, b)).toThrow(InternError);
          },
        ),
        { numRuns: 100 },
      );
    });

    it("rankByCosine returns descending scores and preserves all candidates", () => {
      fc.assert(
        fc.property(
          fc.array(fc.double({ min: -100, max: 100, noNaN: true, noDefaultInfinity: true }), {
            minLength: 3,
            maxLength: 3,
          }),
          fc.array(
            fc.array(fc.double({ min: -100, max: 100, noNaN: true, noDefaultInfinity: true }), {
              minLength: 3,
              maxLength: 3,
            }),
            { minLength: 1, maxLength: 10 },
          ),
          (q, vecs) => {
            const ranked = rankByCosine(
              q,
              vecs.map((vec, i) => ({ item: i, vec })),
            );
            expect(ranked.length).toBe(vecs.length);
            for (let i = 1; i < ranked.length; i++) {
              expect(ranked[i - 1].score).toBeGreaterThanOrEqual(ranked[i].score);
            }
          },
        ),
        { numRuns: 100 },
      );
    });
  });

  describe("guardrails, prompt sanitization, JSON parsing, and formatting", () => {
    it("applyConfidenceThreshold fails closed by default on below-threshold and non-finite confidences", () => {
      fc.assert(
        fc.property(
          fc.string({ minLength: 1, maxLength: 20 }),
          fc.double(),
          fc.double({ min: 0.05, max: 0.99, noNaN: true }),
          (label, confidence, threshold) => {
            const out = applyConfidenceThreshold({ label, confidence }, { threshold });
            const validConf = Number.isFinite(confidence) && confidence >= 0 && confidence <= 1;
            if (!validConf || confidence < threshold) {
              expect(out.below_threshold).toBe(true);
              expect(out.label).toBeNull();
            } else {
              expect(out.below_threshold).toBe(false);
              expect(out.label).toBe(label);
            }
          },
        ),
        { numRuns: 200 },
      );
    });

    it("findBannedPhrases returns valid indices without throwing on arbitrary strings", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 300 }), (text) => {
          const matches = findBannedPhrases(text);
          for (const m of matches) {
            expect(m.index).toBeGreaterThanOrEqual(0);
            expect(m.index).toBeLessThan(text.length);
          }
        }),
        { numRuns: 150 },
      );
    });

    it("validateCitations partitions citations cleanly and strips unlisted paths", () => {
      fc.assert(
        fc.property(
          fc.array(fc.stringMatching(/^[a-z0-9_./-]{1,20}$/), { minLength: 1, maxLength: 5 }),
          fc.array(
            fc.record({
              path: fc.stringMatching(/^[a-z0-9_./-]{1,20}$/),
              line_range: fc.option(fc.stringMatching(/^[1-9][0-9]{0,2}-[1-9][0-9]{0,2}$/), {
                nil: undefined,
              }),
            }),
            { maxLength: 10 },
          ),
          (allowed, citations) => {
            const res = validateCitations(citations, allowed);
            expect(res.valid.length + res.stripped.length).toBe(citations.length);
            const allowedNorm = new Set(allowed.map(normalizePath));
            for (const v of res.valid) {
              expect(allowedNorm.has(normalizePath(v.path))).toBe(true);
            }
          },
        ),
        { numRuns: 150 },
      );
    });

    it("parseCitations never throws on arbitrary text", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 300 }), (text) => {
          const parsed = parseCitations(text);
          expect(Array.isArray(parsed)).toBe(true);
        }),
        { numRuns: 150 },
      );
    });

    it("strictStringArray rejects all string inputs and accepts valid string arrays", () => {
      const schema = strictStringArray({ min: 1, max: 5, minItemLen: 1, fieldName: "items" });
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        fc.assert(
          fc.property(fc.string({ maxLength: 150 }), (rawStr) => {
            const res = schema.safeParse(rawStr);
            expect(res.success).toBe(false);
          }),
          { numRuns: 100 },
        );
      } finally {
        errSpy.mockRestore();
      }

      fc.assert(
        fc.property(
          fc.array(fc.string({ minLength: 1, maxLength: 20 }), { minLength: 1, maxLength: 5 }),
          (arr) => {
            const res = schema.safeParse(arr);
            expect(res.success).toBe(true);
          },
        ),
        { numRuns: 100 },
      );
    });

    it("tool Zod schemas never throw uncaught exceptions on arbitrary inputs", () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const schemas = [
        classifySchema,
        triageLogsSchema,
        batchProofCheckSchema,
        artifactPruneSchema,
        artifactExportToPathSchema,
        incidentPackSchema,
        corpusSearchSchema,
      ];
      try {
        fc.assert(
          fc.property(fc.anything(), (payload) => {
            for (const schema of schemas) {
              const res = schema.safeParse(payload);
              expect(typeof res.success).toBe("boolean");
            }
          }),
          { numRuns: 120 },
        );
      } finally {
        errSpy.mockRestore();
      }
    });

    it("stripInjectionVectors and sanitizePromptField remove CR/LF and triple backticks", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 150 }), (raw) => {
          const cleaned = stripInjectionVectors(raw);
          expect(cleaned).not.toMatch(/[\r\n]/);
          expect(cleaned).not.toContain("```");
          if (cleaned.length <= 80) {
            expect(sanitizePromptField(raw, { fieldName: "q", maxChars: 80 })).toBe(cleaned);
          } else {
            expect(() => sanitizePromptField(raw, { fieldName: "q", maxChars: 80 })).toThrow(InternError);
          }
        }),
        { numRuns: 200 },
      );

      fc.assert(
        fc.property(fc.string({ maxLength: 300 }), (raw) => {
          const cleaned = stripInjectionVectors(raw);
          if (cleaned.length <= 200) {
            expect(normalizeCorpusQuery(raw)).toBe(cleaned);
          } else {
            expect(() => normalizeCorpusQuery(raw)).toThrow(InternError);
          }
        }),
        { numRuns: 150 },
      );
    });

    it("parseModelJsonObject, readObjectArray, normalizeRefs, and formatBytes are crash-safe", () => {
      fc.assert(
        fc.property(fc.string({ maxLength: 200 }), (raw) => {
          const obj = parseModelJsonObject(raw);
          expect(obj).toBeTypeOf("object");
          expect(obj).not.toBeNull();
          expect(Array.isArray(obj)).toBe(false);
        }),
        { numRuns: 200 },
      );

      fc.assert(
        fc.property(
          fc.array(fc.anything(), { maxLength: 20 }),
          (mixed) => {
            const objs = readObjectArray({ items: mixed }, "items");
            for (const o of objs) {
              expect(o).toBeTypeOf("object");
              expect(o).not.toBeNull();
              expect(Array.isArray(o)).toBe(false);
            }
          },
        ),
        { numRuns: 150 },
      );

      fc.assert(
        fc.property(
          fc.array(fc.oneof(fc.string({ maxLength: 8 }), fc.integer(), fc.constant(null)), { maxLength: 15 }),
          fc.array(fc.string({ maxLength: 8 }), { maxLength: 5 }),
          (refs, validList) => {
            const validIds = new Set(validList);
            const res = normalizeRefs(refs, validIds);
            for (const v of res.valid) {
              expect(validIds.has(v)).toBe(true);
            }
            expect(new Set(res.valid).size).toBe(res.valid.length);
          },
        ),
        { numRuns: 150 },
      );

      fc.assert(
        fc.property(fc.double(), (bytes) => {
          const formatted = formatBytes(bytes);
          expect(typeof formatted).toBe("string");
          expect(formatted.length).toBeGreaterThan(0);
        }),
        { numRuns: 150 },
      );
    });
  });
});
