/**
 * Canonical path resolution & boundary-safe containment helpers.
 *
 * Resolves symlinks (and Windows junctions) for:
 *   - existing targets (via realpath),
 *   - dangling symlinks (via lstat + readlink up to a bounded hop limit), and
 *   - not-yet-created descendants under an existing (possibly symlinked) ancestor.
 *
 * Fails closed on symlink loops or unexpected filesystem errors so security
 * gates never fall back to lexical comparisons when resolution is unsafe.
 */

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { InternError } from "./errors.js";

const DEFAULT_MAX_SYMLINK_DEPTH = 40;

export interface ResolveCanonicalOptions {
  maxSymlinkDepth?: number;
}

/**
 * Synchronously resolve `p` to its canonical real path.
 * Follows existing targets, dangling symlinks, and intermediate symlinked
 * directories before re-attaching any non-existent trailing segments.
 */
export function resolveCanonicalPathSync(
  p: string,
  opts: ResolveCanonicalOptions = {},
): string {
  const maxDepth = opts.maxSymlinkDepth ?? DEFAULT_MAX_SYMLINK_DEPTH;
  let depth = 0;
  let cur = resolve(p);
  const tail: string[] = [];

  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length === 0 ? real : join(real, ...tail.slice().reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw err;
      }
      // Distinguish a dangling symlink/junction from a truly absent segment.
      let isLink = false;
      try {
        isLink = lstatSync(cur).isSymbolicLink();
      } catch (lstatErr) {
        if ((lstatErr as NodeJS.ErrnoException).code !== "ENOENT") {
          throw lstatErr;
        }
      }
      if (isLink) {
        depth += 1;
        if (depth > maxDepth) {
          throw new InternError(
            "SCHEMA_INVALID",
            `Too many symlink hops while resolving path: ${p}`,
            "Break the symlink loop or pass a direct real path.",
            false,
          );
        }
        const linkTarget = readlinkSync(cur);
        cur = resolve(dirname(cur), linkTarget);
        continue;
      }
      const parent = dirname(cur);
      if (parent === cur) {
        return tail.length === 0 ? cur : join(cur, ...tail.slice().reverse());
      }
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Asynchronously resolve `p` to its canonical real path.
 * Async twin of {@link resolveCanonicalPathSync} for non-blocking I/O flows.
 */
export async function resolveCanonicalPathAsync(
  p: string,
  opts: ResolveCanonicalOptions = {},
): Promise<string> {
  const maxDepth = opts.maxSymlinkDepth ?? DEFAULT_MAX_SYMLINK_DEPTH;
  let depth = 0;
  let cur = resolve(p);
  const tail: string[] = [];

  for (;;) {
    try {
      const real = await realpath(cur);
      return tail.length === 0 ? real : join(real, ...tail.slice().reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") {
        throw err;
      }
      let isLink = false;
      try {
        isLink = (await lstat(cur)).isSymbolicLink();
      } catch (lstatErr) {
        if ((lstatErr as NodeJS.ErrnoException).code !== "ENOENT") {
          throw lstatErr;
        }
      }
      if (isLink) {
        depth += 1;
        if (depth > maxDepth) {
          throw new InternError(
            "SCHEMA_INVALID",
            `Too many symlink hops while resolving path: ${p}`,
            "Break the symlink loop or pass a direct real path.",
            false,
          );
        }
        const linkTarget = await readlink(cur);
        cur = resolve(dirname(cur), linkTarget);
        continue;
      }
      const parent = dirname(cur);
      if (parent === cur) {
        return tail.length === 0 ? cur : join(cur, ...tail.slice().reverse());
      }
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Boundary-safe containment check: returns true iff `child` equals `root` or
 * is a strict descendant of `root`. Rejects `..` climb-outs and cross-drive
 * paths (where `path.relative` returns an absolute path on Windows).
 *
 * Callers enforcing symlink safety MUST pass canonicalized paths from
 * {@link resolveCanonicalPathSync} / {@link resolveCanonicalPathAsync}.
 */
export function isPathContained(child: string, root: string): boolean {
  let c = resolve(child);
  let r = resolve(root);
  if (process.platform === "win32") {
    c = c.normalize("NFC").toLowerCase();
    r = r.normalize("NFC").toLowerCase();
  }
  const rel = relative(r, c);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const firstSeg = rel.split(/[/\\]/)[0];
  return firstSeg !== "..";
}
