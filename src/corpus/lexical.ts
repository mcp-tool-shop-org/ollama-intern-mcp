/**
 * Lexical index + BM25 scorer — the "keyword truth" rail.
 *
 * This file is deliberately narrow: it produces one trustworthy primitive,
 * `scoreLexical(query, index)`, that returns deterministic field-aware
 * BM25 scores over v2 chunks. No fusion, no modes, no synthesis — slice 3
 * layers those on top.
 *
 * Four fields are scored independently and then combined into a single
 * `score`, but the per-field breakdown is preserved on every result so
 * slice 3 can recombine them (e.g. title_path mode) without reworking
 * this layer.
 *
 * Field identity matters:
 *   - title         : the file's first H1 (if any)
 *   - heading_path  : the breadcrumb stack for the chunk's section
 *   - path          : file path tokens (dirs, base name, extension)
 *   - body          : the chunk text itself
 *
 * Determinism guarantees:
 *   - Sort by score desc, then (path asc, chunk_index asc) as tie-break.
 *   - Zero-score chunks are omitted.
 *   - Tokenizer is pure: same input → same tokens on every machine,
 *     independent of the host locale (it never consults one). That is a
 *     determinism guarantee, NOT a coverage one — the tokenizer is
 *     ASCII-only, so non-ASCII scripts are not searchable on this rail.
 *     See `tokenize` for exactly what that costs.
 *   - Stopword set is a fixed list in this file (no env lookup).
 */

import type { CorpusChunk } from "./storage.js";

// BM25 constants — classic Robertson/Walker defaults.
const BM25_K1 = 1.2;
const BM25_B = 0.75;

// Default per-field weights. Metadata matches outweigh body because a
// term in the title almost always means "this document is about that
// thing" while a term in the body can be incidental.
export const DEFAULT_FIELD_WEIGHTS = {
  title: 3.0,
  heading: 2.0,
  path: 1.5,
  body: 1.0,
} as const;

// Small, conservative English stopword list. Applied at BOTH index and
// query time so IDF statistics stay consistent. Kept short on purpose —
// overly aggressive stopword removal eats legitimate technical terms.
const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "being", "but", "by",
  "do", "does", "did", "for", "from", "had", "has", "have", "he", "her",
  "him", "his", "i", "if", "in", "into", "is", "it", "its", "me", "my",
  "of", "on", "or", "our", "she", "so", "than", "that", "the", "their",
  "them", "these", "they", "this", "those", "to", "us", "was", "we", "were",
  "will", "with", "you", "your",
]);

export function isStopword(term: string): boolean {
  return STOPWORDS.has(term);
}

/**
 * Generic tokenizer for body/title/heading text.
 * Lowercases, splits on non-alphanumeric, drops stopwords and empties.
 * No stemming, no fuzzy matching — those are explicit slice-3+ decisions.
 *
 * ASCII-ONLY, and the limitation is load-bearing (F-90e1bb67): the splitter
 * is /[^a-z0-9]+/, so every character outside ASCII a–z / 0–9 acts as a
 * SEPARATOR rather than as part of a term. Consequences worth knowing
 * before pointing this at a non-English corpus:
 *
 *   - CJK, Cyrillic, Greek, Hebrew, Arabic text tokenizes to nothing, so
 *     such a corpus is unsearchable on the keyword rail and contributes
 *     nothing to hybrid fusion — with no error, just zero signal.
 *   - Accented Latin splits at the accent: "café" → ["caf"], "naïve" →
 *     ["na", "ve"]. Indexing and querying are affected identically, so the
 *     halves still match each other — but they will not match the
 *     unaccented spelling.
 *   - Applied at BOTH index and query time, which is what keeps the IDF
 *     statistics consistent.
 *
 * A query made entirely of such characters (or entirely of stopwords)
 * yields zero terms; `searcher.hasNoLexicalTerms` detects that case so the
 * tool layer can say why retrieval was empty instead of reporting "no
 * matches".
 */
export function tokenize(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const raw = lower.split(/[^a-z0-9]+/);
  const out: string[] = [];
  for (const t of raw) {
    if (t.length === 0) continue;
    if (STOPWORDS.has(t)) continue;
    out.push(t);
  }
  return out;
}

/**
 * Path tokenizer — same splitter as body, but runs the full path through
 * so dirs, base name stem, and extension each become searchable tokens.
 * Absolute-path prefixes (drive letters, leading slashes) contribute
 * nothing once split, which is the right behavior.
 */
export function tokenizePath(path: string): string[] {
  return tokenize(path);
}

/**
 * Heading tokenizer — flattens the heading_path breadcrumb into tokens.
 * Deeper headings contribute the same as shallower ones; weighting by
 * depth is a slice-3+ concern.
 */
export function tokenizeHeadings(headingPath: string[]): string[] {
  const joined = headingPath.join(" ");
  return tokenize(joined);
}

export type FieldName = "body" | "heading" | "title" | "path";

const ALL_FIELDS: readonly FieldName[] = ["body", "heading", "title", "path"];

export interface FieldPosting {
  docIdx: number;
  tf: number;
}

interface LexicalDoc {
  chunkId: string;
  chunkIndex: number;
  path: string;
  tokens: Record<FieldName, Map<string, number>>;
  len: Record<FieldName, number>;
}

export interface LexicalIndex {
  chunkCount: number;
  avg: Record<FieldName, number>;
  /** Document frequency per field: term -> number of chunks whose field contains it. */
  df: Record<FieldName, Map<string, number>>;
  /** Inverted postings per field: term -> list of (docIdx, tf) entries. */
  postings: Record<FieldName, Map<string, FieldPosting[]>>;
  docs: LexicalDoc[];
}

export interface LexicalScore {
  chunkId: string;
  chunkIndex: number;
  path: string;
  score: number;
  fieldScores: Record<FieldName, number>;
  matchedTerms: string[];
}

function countTokens(tokens: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tokens) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
}

/**
 * Build the in-memory lexical index from the chunks of a loaded corpus.
 * Idempotent and deterministic: same input corpus → identical index.
 */
export function buildLexicalIndex(
  chunks: CorpusChunk[],
  titles: Record<string, string | null>,
): LexicalIndex {
  const docs: LexicalDoc[] = [];
  const df: Record<FieldName, Map<string, number>> = {
    body: new Map(),
    heading: new Map(),
    title: new Map(),
    path: new Map(),
  };
  const postings: Record<FieldName, Map<string, FieldPosting[]>> = {
    body: new Map(),
    heading: new Map(),
    title: new Map(),
    path: new Map(),
  };
  const totals: Record<FieldName, number> = { body: 0, heading: 0, title: 0, path: 0 };

  for (let docIdx = 0; docIdx < chunks.length; docIdx++) {
    const c = chunks[docIdx];
    const bodyTokens = tokenize(c.text);
    const headingTokens = tokenizeHeadings(c.heading_path);
    const title = titles[c.path] ?? "";
    const titleTokens = tokenize(title);
    const pathTokens = tokenizePath(c.path);

    const doc: LexicalDoc = {
      chunkId: c.id,
      chunkIndex: c.chunk_index,
      path: c.path,
      tokens: {
        body: countTokens(bodyTokens),
        heading: countTokens(headingTokens),
        title: countTokens(titleTokens),
        path: countTokens(pathTokens),
      },
      len: {
        body: bodyTokens.length,
        heading: headingTokens.length,
        title: titleTokens.length,
        path: pathTokens.length,
      },
    };
    docs.push(doc);

    for (const field of ALL_FIELDS) {
      totals[field] += doc.len[field];
      const fieldDf = df[field];
      const fieldPostings = postings[field];
      for (const [term, tf] of doc.tokens[field]) {
        fieldDf.set(term, (fieldDf.get(term) ?? 0) + 1);
        let list = fieldPostings.get(term);
        if (list === undefined) {
          list = [];
          fieldPostings.set(term, list);
        }
        list.push({ docIdx, tf });
      }
    }
  }

  const n = docs.length;
  const avg: Record<FieldName, number> = {
    body: n === 0 ? 0 : totals.body / n,
    heading: n === 0 ? 0 : totals.heading / n,
    title: n === 0 ? 0 : totals.title / n,
    path: n === 0 ? 0 : totals.path / n,
  };

  return { chunkCount: n, avg, df, postings, docs };
}

/**
 * BM25+ IDF variant: ln((N - df + 0.5) / (df + 0.5) + 1).
 * The +1 inside the log keeps IDF non-negative for very common terms.
 */
function bm25Idf(n: number, df: number): number {
  return Math.log((n - df + 0.5) / (df + 0.5) + 1);
}

function bm25TermContrib(tf: number, idf: number, docLen: number, avgLen: number): number {
  const normLen = avgLen === 0 ? 1 : docLen / avgLen;
  const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * normLen);
  return idf * ((tf * (BM25_K1 + 1)) / denom);
}

export interface ScoreLexicalOptions {
  weights?: Partial<Record<FieldName, number>>;
  /** Override the query tokenizer. Default = tokenize(). */
  queryTokens?: string[];
}

interface CandidateAccumulator {
  fieldScores: Record<FieldName, number>;
  matchedSet: Set<string>;
}

/**
 * Score matching chunks in the index against `query` using the inverted
 * postings lists. Returns only chunks with score > 0, sorted score desc,
 * (path asc, chunk_index asc) tie-break.
 *
 * Field scores are preserved on every result so slice 3 can recombine
 * without rescoring.
 */
export function scoreLexical(
  query: string,
  index: LexicalIndex,
  opts: ScoreLexicalOptions = {},
): LexicalScore[] {
  const queryTerms = [...new Set(opts.queryTokens ?? tokenize(query))];
  if (queryTerms.length === 0 || index.chunkCount === 0) return [];

  const weights: Record<FieldName, number> = {
    title: opts.weights?.title ?? DEFAULT_FIELD_WEIGHTS.title,
    heading: opts.weights?.heading ?? DEFAULT_FIELD_WEIGHTS.heading,
    path: opts.weights?.path ?? DEFAULT_FIELD_WEIGHTS.path,
    body: opts.weights?.body ?? DEFAULT_FIELD_WEIGHTS.body,
  };

  // Traverse postings only for positively weighted fields so zero-weight
  // modes (e.g. title_path with body=0) never scan large body posting lists.
  const activeFields: FieldName[] = [];
  const inactiveFields: FieldName[] = [];
  for (const field of ALL_FIELDS) {
    if (weights[field] > 0) activeFields.push(field);
    else inactiveFields.push(field);
  }
  if (activeFields.length === 0) return [];

  const candidates = new Map<number, CandidateAccumulator>();

  for (const field of activeFields) {
    const avgLen = index.avg[field];
    const fieldPostings = index.postings[field];
    const fieldDf = index.df[field];
    for (const term of queryTerms) {
      const list = fieldPostings.get(term);
      if (list === undefined || list.length === 0) continue;
      const df = fieldDf.get(term) ?? list.length;
      const idf = bm25Idf(index.chunkCount, df);
      for (let i = 0; i < list.length; i++) {
        const { docIdx, tf } = list[i];
        const doc = index.docs[docIdx];
        const docLen = doc.len[field];
        if (docLen === 0) continue;
        let acc = candidates.get(docIdx);
        if (acc === undefined) {
          acc = {
            fieldScores: { body: 0, heading: 0, title: 0, path: 0 },
            matchedSet: new Set<string>(),
          };
          candidates.set(docIdx, acc);
        }
        acc.fieldScores[field] += bm25TermContrib(tf, idf, docLen, avgLen);
        acc.matchedSet.add(term);
      }
    }
  }

  if (candidates.size === 0) return [];

  // Populate raw fieldScores + matchedTerms for zero-weight fields on the
  // matched candidate set only (preserves title_path's raw body breakdown).
  if (inactiveFields.length > 0) {
    for (const field of inactiveFields) {
      const avgLen = index.avg[field];
      const fieldDf = index.df[field];
      const termIdfs: Array<[string, number]> = [];
      for (const term of queryTerms) {
        const df = fieldDf.get(term);
        if (df !== undefined && df > 0) {
          termIdfs.push([term, bm25Idf(index.chunkCount, df)]);
        }
      }
      if (termIdfs.length === 0) continue;
      for (const [docIdx, acc] of candidates) {
        const doc = index.docs[docIdx];
        const docLen = doc.len[field];
        if (docLen === 0) continue;
        const tokenMap = doc.tokens[field];
        for (const [term, idf] of termIdfs) {
          const tf = tokenMap.get(term) ?? 0;
          if (tf === 0) continue;
          acc.fieldScores[field] += bm25TermContrib(tf, idf, docLen, avgLen);
          acc.matchedSet.add(term);
        }
      }
    }
  }

  const results: LexicalScore[] = [];
  for (const [docIdx, acc] of candidates) {
    const combined =
      weights.title * acc.fieldScores.title +
      weights.heading * acc.fieldScores.heading +
      weights.path * acc.fieldScores.path +
      weights.body * acc.fieldScores.body;
    if (combined <= 0) continue;
    const doc = index.docs[docIdx];
    results.push({
      chunkId: doc.chunkId,
      chunkIndex: doc.chunkIndex,
      path: doc.path,
      score: combined,
      fieldScores: acc.fieldScores,
      matchedTerms: [...acc.matchedSet].sort(),
    });
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    return a.chunkIndex - b.chunkIndex;
  });
  return results;
}
