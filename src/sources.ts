/**
 * Shared source-file loader used by tools that accept `source_paths[]`.
 *
 * The point of a path-based tool input is context preservation — Claude does
 * not pre-read the file, the server does. Keep this module fast and boring.
 */

import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { InternError } from "./errors.js";
import { formatBytes } from "./format.js";

export interface LoadedSource {
  path: string;
  body: string;
}

/**
 * Hard cap on a single source file's byte size — mirrors the indexer's
 * MAX_FILE_BYTES. We still reject over-cap files via the already-open handle's
 * stat BEFORE any read, with a distinct SOURCE_FILE_TOO_LARGE error, and for
 * in-cap files we read at most `perFileMax * 4` UTF-8 bytes so large files
 * never get buffered in full just to slice off the first `perFileMax` chars.
 */
export const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const LOAD_SOURCES_CONCURRENCY = 8;

async function readSingleSource(
  p: string,
  perFileMax: number,
  maxBytes: number,
): Promise<LoadedSource> {
  const abs = resolve(p);
  // Open once and operate on the handle: the is-file check, size gate, and
  // bounded prefix read all observe the same inode (CodeQL js/file-system-race).
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  try {
    fh = await open(abs, "r");
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new InternError(
        "SOURCE_PATH_NOT_FOUND",
        `Not a file: ${p}`,
        "Check that the path points at a regular file, not a directory. Tools that accept source_paths (research, summarize_deep, brief/pack tools) never recurse into directories — list each file explicitly, or run `ollama_corpus_index` first if you need to cover a whole tree.",
        false,
      );
    }
    // Size gate BEFORE reading — st.size reports the bytes of this exact handle.
    if (st.size > maxBytes) {
      throw new InternError(
        "SOURCE_FILE_TOO_LARGE",
        `Source file exceeds the ${formatBytes(maxBytes)} cap (${formatBytes(st.size)}): ${p}`,
        `This tool only uses the first ${perFileMax.toLocaleString("en-US")} chars, so a huge file is wasteful and can OOM the server. Split the file, point at a smaller excerpt, or run 'ollama_corpus_index' to search a large corpus without loading it whole.`,
        false,
      );
    }

    const limitChars = Math.max(0, perFileMax);
    if (limitChars === 0 || st.size === 0) {
      return { path: p, body: "" };
    }

    // UTF-8 uses at most 4 bytes per Unicode code point (<= 4 bytes per JS char),
    // so reading min(st.size, limitChars * 4) bytes guarantees at least limitChars
    // decoded characters without buffering megabytes of discarded tail bytes.
    const bytesToRead = Math.min(st.size, limitChars * 4);
    const buf = Buffer.allocUnsafe(bytesToRead);
    let offset = 0;
    while (offset < bytesToRead) {
      const { bytesRead } = await fh.read(buf, offset, bytesToRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }

    const decoder = new StringDecoder("utf8");
    const sliceBuf = buf.subarray(0, offset);
    const decoded =
      offset < st.size
        ? decoder.write(sliceBuf)
        : decoder.write(sliceBuf) + decoder.end();
    return { path: p, body: decoded.slice(0, limitChars) };
  } catch (err) {
    if (err instanceof InternError) throw err;
    throw new InternError(
      "SOURCE_PATH_NOT_FOUND",
      `Cannot read source path: ${p} — ${(err as Error).message}`,
      "Check the path exists and is readable.",
      false,
    );
  } finally {
    await fh?.close();
  }
}

/**
 * Read each path up to `perFileMax` chars per file, returning in input order.
 * Runs bounded parallel reads while preserving deterministic first-error
 * precedence (SOURCE_PATH_NOT_FOUND / SOURCE_FILE_TOO_LARGE) in input order.
 */
export async function loadSources(
  paths: string[],
  perFileMax: number,
  maxBytes: number = MAX_SOURCE_BYTES,
): Promise<LoadedSource[]> {
  if (paths.length === 0) return [];
  const results = new Array<
    { ok: true; value: LoadedSource } | { ok: false; err: unknown }
  >(paths.length);
  let nextIdx = 0;
  const workerCount = Math.min(LOAD_SOURCES_CONCURRENCY, paths.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= paths.length) return;
        try {
          const value = await readSingleSource(paths[idx]!, perFileMax, maxBytes);
          results[idx] = { ok: true, value };
        } catch (err) {
          results[idx] = { ok: false, err };
        }
      }
    }),
  );

  const loaded: LoadedSource[] = [];
  for (const r of results) {
    if (!r.ok) throw r.err;
    loaded.push(r.value);
  }
  return loaded;
}

/** Format loaded sources as a single prompt block with begin/end markers per file. */
export function formatSourcesBlock(sources: LoadedSource[]): string {
  return sources
    .map((s) => `=== BEGIN ${s.path} ===\n${s.body}\n=== END ${s.path} ===`)
    .join("\n\n");
}
