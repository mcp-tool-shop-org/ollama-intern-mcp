/**
 * Regression suite for Stitch Loop core security & performance fixes:
 *   1. b386abc3 — batch_proof_check enforces INTERN_BATCH_PROOF_ALLOWED_ROOTS
 *                 AND symlink resolution on files[] / cwd.
 *   2. f014a5e2 & 84d27ef5 — symlink resolution & protected-path confirmation
 *                 in matchesProtectedPath, resolvePackArtifactDir, and
 *                 ollama_artifact_export_to_path (source & destination).
 *   3. dbd5997c — assertSafePath / assertSafePathAsync caches root realpaths
 *                 and avoids repeated blocking realpathSync calls on multi-file
 *                 manifest loads and indexing passes.
 *   4. 3e6ae187 — bounded in-memory corpus + lazy BM25 LexicalIndex cache
 *                 with stat (mtimeMs, size) invalidation and immutability.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, writeFile, readFile, mkdir, symlink, utimes } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const { realpathSyncCounter, fakeHome } = vi.hoisted(() => ({
  realpathSyncCounter: { count: 0 },
  fakeHome: { value: null as string | null },
}));
vi.mock("node:os", async (importActual) => {
  const actual = await importActual<typeof import("node:os")>();
  const wrappedHomedir = () => fakeHome.value ?? actual.homedir();
  return {
    ...actual,
    homedir: wrappedHomedir,
    default: { ...actual, homedir: wrappedHomedir },
  };
});
vi.mock("node:fs", async (importActual) => {
  const actual = await importActual<typeof import("node:fs")>();
  const wrapped = Object.assign(
    (p: Parameters<typeof actual.realpathSync>[0], options?: Parameters<typeof actual.realpathSync>[1]) => {
      realpathSyncCounter.count += 1;
      return actual.realpathSync(p, options);
    },
    { native: actual.realpathSync.native },
  );
  return {
    ...actual,
    realpathSync: wrapped,
    default: { ...actual, realpathSync: wrapped },
  };
});

import {
  handleBatchProofCheck,
  __setSpawner,
  type SpawnOutcome,
} from "../src/tools/batchProofCheck.js";
import { matchesProtectedPath } from "../src/protectedPaths.js";
import { resolvePackArtifactDir } from "../src/tools/packs/artifactWrite.js";
import { handleArtifactExportToPath } from "../src/tools/artifactExportToPath.js";
import {
  assertSafePath,
  assertSafePathAsync,
  clearAllowedRootsCache,
  loadManifest,
  MANIFEST_SCHEMA_VERSION,
} from "../src/corpus/manifest.js";
import {
  CORPUS_SCHEMA_VERSION,
  clearCorpusCache,
  getCachedLexicalIndex,
  getCorpusCacheStats,
  loadCorpus,
  saveCorpus,
  corpusPath,
  type CorpusFile,
} from "../src/corpus/storage.js";
import { searchCorpus } from "../src/corpus/searcher.js";
import { handleCorpusSearch } from "../src/tools/corpusSearch.js";
import { handleCorpusAnswer } from "../src/tools/corpusAnswer.js";
import { PROFILES } from "../src/profiles.js";
import { NullLogger } from "../src/observability.js";
import type {
  OllamaClient,
  GenerateRequest,
  GenerateResponse,
  ChatRequest,
  ChatResponse,
  EmbedRequest,
  EmbedResponse,
} from "../src/ollama.js";
import type { Residency } from "../src/envelope.js";
import type { RunContext } from "../src/runContext.js";

function makeClient(dim = 4): OllamaClient {
  const unit = Array.from({ length: dim }, (_, i) => (i === 0 ? 1 : 0));
  return {
    async generate(_r: GenerateRequest): Promise<GenerateResponse> {
      return {
        model: "qwen3:8b",
        response: "Grounded answer citing [1].",
        done: true,
        prompt_eval_count: 10,
        eval_count: 8,
      };
    },
    async chat(_r: ChatRequest): Promise<ChatResponse> {
      throw new Error("not used");
    },
    async embed(r: EmbedRequest): Promise<EmbedResponse> {
      const inputs = Array.isArray(r.input) ? r.input : [r.input];
      return { model: r.model, embeddings: inputs.map(() => unit.slice()) };
    },
    async residency(_m: string): Promise<Residency | null> {
      return null;
    },
  };
}

function makeCtx(): RunContext {
  return {
    client: makeClient(),
    tiers: PROFILES["dev-rtx5080"].tiers,
    timeouts: PROFILES["dev-rtx5080"].timeouts,
    hardwareProfile: "dev-rtx5080",
    logger: new NullLogger(),
  };
}

function okSpawn(): SpawnOutcome {
  return { stdout: "ok", stderr: "", exit_code: 0, timed_out: false, not_found: false, elapsed_ms: 1 };
}

/** Create a directory link (junction on Windows, dir symlink on POSIX). */
async function createDirLink(target: string, linkPath: string): Promise<void> {
  await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

/** Try creating a file symlink; returns false only if OS denies file symlinks (EPERM). */
async function tryCreateFileLink(target: string, linkPath: string): Promise<boolean> {
  try {
    await symlink(target, linkPath, "file");
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return false;
    throw err;
  }
}

function makeCorpusFixture(name: string, chunkCount: number, model: string, tag = "alpha"): CorpusFile {
  const chunks = Array.from({ length: chunkCount }, (_, i) => ({
    id: `c-${i}`,
    path: `/virtual/doc-${i % 10}.md`,
    file_hash: `sha256:${i}`,
    file_mtime: "2026-12-29T00:00:00.000Z",
    chunk_index: i,
    char_start: 0,
    char_end: 40,
    text: `Chunk ${i} discusses ${tag} runtime safety and symlink validation.`,
    vector: [i % 2 === 0 ? 1 : 0.8, 0.1, 0, 0],
    heading_path: [`Section ${i % 5}`],
    chunk_type: "paragraph" as const,
  }));
  return {
    schema_version: CORPUS_SCHEMA_VERSION,
    name,
    model_version: model,
    model_digest: null,
    indexed_at: "2026-12-29T00:00:00.000Z",
    chunk_chars: 800,
    chunk_overlap: 100,
    stats: { documents: 10, chunks: chunks.length, total_chars: chunks.reduce((s, c) => s + c.text.length, 0) },
    titles: { "/virtual/doc-0.md": `${tag} Overview` },
    chunks,
  };
}

// ── 1. b386abc3: batch_proof_check operator root cap & symlink resolution ──

describe("b386abc3 — batch_proof_check INTERN_BATCH_PROOF_ALLOWED_ROOTS + symlink safety", () => {
  let root: string;
  let safeDir: string;
  let outsideDir: string;
  let origOpRoots: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oim-bpc-"));
    safeDir = join(root, "safe");
    outsideDir = join(root, "outside");
    await mkdir(safeDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(safeDir, "ok.py"), "def test_ok(): pass\n", "utf8");
    await writeFile(join(outsideDir, "evil.py"), "def test_evil(): pass\n", "utf8");
    origOpRoots = process.env.INTERN_BATCH_PROOF_ALLOWED_ROOTS;
    process.env.INTERN_BATCH_PROOF_ALLOWED_ROOTS = safeDir;
  });

  afterEach(async () => {
    __setSpawner(null);
    if (origOpRoots === undefined) delete process.env.INTERN_BATCH_PROOF_ALLOWED_ROOTS;
    else process.env.INTERN_BATCH_PROOF_ALLOWED_ROOTS = origOpRoots;
    await rm(root, { recursive: true, force: true });
  });

  it("rejects files[] outside INTERN_BATCH_PROOF_ALLOWED_ROOTS even when caller widens allowed_roots", async () => {
    let spawned = 0;
    __setSpawner(async () => {
      spawned += 1;
      return okSpawn();
    });
    await expect(
      handleBatchProofCheck(
        {
          checks: ["pytest"],
          cwd: safeDir,
          allowed_roots: [safeDir, outsideDir],
          files: [join(outsideDir, "evil.py")],
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({
      code: "SCHEMA_INVALID",
      message: expect.stringContaining("INTERN_BATCH_PROOF_ALLOWED_ROOTS"),
    });
    expect(spawned).toBe(0);
  });

  it("rejects a files[] path inside safeDir traversing through a symlink/junction to outsideDir", async () => {
    const linkDir = join(safeDir, "linked-out");
    await createDirLink(outsideDir, linkDir);
    let spawned = 0;
    __setSpawner(async () => {
      spawned += 1;
      return okSpawn();
    });
    await expect(
      handleBatchProofCheck(
        {
          checks: ["pytest"],
          cwd: safeDir,
          allowed_roots: [safeDir],
          files: [join(linkDir, "evil.py")],
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "SCHEMA_INVALID" });
    expect(spawned).toBe(0);
  });

  it("rejects a symlinked cwd pointing outside INTERN_BATCH_PROOF_ALLOWED_ROOTS", async () => {
    const linkCwd = join(safeDir, "cwd-escape");
    await createDirLink(outsideDir, linkCwd);
    let spawned = 0;
    __setSpawner(async () => {
      spawned += 1;
      return okSpawn();
    });
    await expect(
      handleBatchProofCheck(
        {
          checks: ["pytest"],
          cwd: linkCwd,
          allowed_roots: [safeDir],
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "SCHEMA_INVALID" });
    expect(spawned).toBe(0);
  });

  it("allows files[] strictly contained inside INTERN_BATCH_PROOF_ALLOWED_ROOTS", async () => {
    let spawnedFiles: string[] = [];
    __setSpawner(async (_cmd, args) => {
      spawnedFiles = args;
      return okSpawn();
    });
    const env = await handleBatchProofCheck(
      {
        checks: ["pytest"],
        cwd: safeDir,
        allowed_roots: [safeDir],
        files: ["ok.py"],
      },
      makeCtx(),
    );
    expect(env.result.all_passed).toBe(true);
    expect(spawnedFiles.some((a) => a.endsWith("ok.py"))).toBe(true);
  });

  it("rejects a direct file symlink escaping allowed roots (when OS permits file symlinks)", async () => {
    const fileLink = join(safeDir, "evil-link.py");
    const created = await tryCreateFileLink(join(outsideDir, "evil.py"), fileLink);
    if (!created) return;
    let spawned = 0;
    __setSpawner(async () => {
      spawned += 1;
      return okSpawn();
    });
    await expect(
      handleBatchProofCheck(
        {
          checks: ["pytest"],
          cwd: safeDir,
          allowed_roots: [safeDir],
          files: [fileLink],
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "SCHEMA_INVALID" });
    expect(spawned).toBe(0);
  });
});

// ── 2. f014a5e2 & 84d27ef5: symlinks + protected paths ────────────────────

describe("f014a5e2 & 84d27ef5 — symlink resolution & protected-path checks", () => {
  let root: string;
  let artifactRoot: string;
  let safeDir: string;
  let protectedMemoryDir: string;
  let outsideDir: string;
  let origArtifactDir: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oim-sym-"));
    artifactRoot = join(root, "artifacts");
    safeDir = join(root, "safe");
    protectedMemoryDir = join(root, "memory");
    outsideDir = join(root, "outside");
    await mkdir(join(artifactRoot, "incident"), { recursive: true });
    await mkdir(safeDir, { recursive: true });
    await mkdir(protectedMemoryDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    origArtifactDir = process.env.INTERN_ARTIFACT_DIR;
    process.env.INTERN_ARTIFACT_DIR = artifactRoot;
  });

  afterEach(async () => {
    if (origArtifactDir === undefined) delete process.env.INTERN_ARTIFACT_DIR;
    else process.env.INTERN_ARTIFACT_DIR = origArtifactDir;
    await rm(root, { recursive: true, force: true });
  });

  async function writeSampleIncident(slug = "inc-sec"): Promise<{ jsonPath: string; mdPath: string }> {
    const dir = join(artifactRoot, "incident");
    const jsonPath = join(dir, `${slug}.json`);
    const mdPath = join(dir, `${slug}.md`);
    await writeFile(
      jsonPath,
      JSON.stringify({
        schema_version: 1,
        pack: "incident_pack",
        title: slug,
        slug,
        generated_at: "2026-12-29T00:00:00Z",
        hardware_profile: "dev-rtx5080",
        input: { has_log_text: true, source_paths: [], corpus: null, corpus_query: null },
        triage: null,
        brief: {
          root_cause_hypotheses: [],
          affected_surfaces: [],
          timeline_clues: [],
          next_checks: [],
          evidence: [],
          weak: false,
          coverage_notes: [],
          corpus_used: null,
        },
        artifact: { markdown_path: mdPath, json_path: jsonPath },
        steps: [],
      }),
      "utf8",
    );
    await writeFile(mdPath, "# Safe incident body\n", "utf8");
    return { jsonPath, mdPath };
  }

  it("matchesProtectedPath detects symlinked/junctioned directories pointing into memory/", async () => {
    const linkToMemory = join(safeDir, "harmless-dir");
    await createDirLink(protectedMemoryDir, linkToMemory);
    const result = matchesProtectedPath(join(linkToMemory, "notes.md"));
    expect(result.protected).toBe(true);
    expect(result.rule?.pattern).toBe("memory/");
  });

  it("resolvePackArtifactDir rejects a symlinked dir escaping INTERN_ARTIFACT_DIR and allowed_roots", async () => {
    const escapeInArtifactRoot = join(artifactRoot, "escape-dir");
    await createDirLink(outsideDir, escapeInArtifactRoot);
    expect(() =>
      resolvePackArtifactDir({
        artifact_dir: escapeInArtifactRoot,
        allowed_roots: undefined,
        defaultDir: join(artifactRoot, "incident"),
      }),
    ).toThrow(/not under INTERN_ARTIFACT_DIR/i);

    const escapeInAllowedRoot = join(safeDir, "escape-dir");
    await createDirLink(outsideDir, escapeInAllowedRoot);
    expect(() =>
      resolvePackArtifactDir({
        artifact_dir: escapeInAllowedRoot,
        allowed_roots: [safeDir],
        defaultDir: join(artifactRoot, "incident"),
      }),
    ).toThrow(/not under INTERN_ARTIFACT_DIR or any allowed_root/i);
  });

  it("ollama_artifact_export_to_path blocks symlink escapes outside allowed_roots", async () => {
    await writeSampleIncident();
    const linkDir = join(safeDir, "out-link");
    await createDirLink(outsideDir, linkDir);
    const target = join(linkDir, "exported.md");

    await expect(
      handleArtifactExportToPath(
        {
          pack: "incident_pack",
          slug: "inc-sec",
          target_path: target,
          allowed_roots: [safeDir],
          overwrite: true,
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "SCHEMA_INVALID" });
    expect(existsSync(join(outsideDir, "exported.md"))).toBe(false);
  });

  it("ollama_artifact_export_to_path blocks unconfirmed writes to protected paths (direct & via symlink) and allows with confirm_write: true", async () => {
    await writeSampleIncident();
    const protectedTarget = join(protectedMemoryDir, "export-note.md");
    await expect(
      handleArtifactExportToPath(
        {
          pack: "incident_pack",
          slug: "inc-sec",
          target_path: protectedTarget,
          allowed_roots: [root],
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "PROTECTED_PATH_WRITE" });
    expect(existsSync(protectedTarget)).toBe(false);

    // Symlinked path inside safeDir pointing into protected memory/.
    const linkToMemory = join(safeDir, "alias-dir");
    await createDirLink(protectedMemoryDir, linkToMemory);
    const symTarget = join(linkToMemory, "via-link.md");
    await expect(
      handleArtifactExportToPath(
        {
          pack: "incident_pack",
          slug: "inc-sec",
          target_path: symTarget,
          allowed_roots: [safeDir, protectedMemoryDir],
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "PROTECTED_PATH_WRITE" });
    expect(existsSync(join(protectedMemoryDir, "via-link.md"))).toBe(false);

    // Explicit confirm_write: true succeeds.
    const env = await handleArtifactExportToPath(
      {
        pack: "incident_pack",
        slug: "inc-sec",
        target_path: protectedTarget,
        allowed_roots: [root],
        confirm_write: true,
      },
      makeCtx(),
    );
    expect(env.result.bytes_written).toBeGreaterThan(0);
    expect(await readFile(protectedTarget, "utf8")).toContain("# Safe incident body");
  });

  it("ollama_artifact_export_to_path blocks a symlinked source .md escaping artifact roots", async () => {
    const dir = join(artifactRoot, "incident");
    const secretFile = join(outsideDir, "secret.md");
    await writeFile(secretFile, "TOP SECRET\n", "utf8");
    const jsonPath = join(dir, "leak.json");
    const mdPath = join(dir, "leak.md");
    const created = await tryCreateFileLink(secretFile, mdPath);
    if (!created) return;

    await writeFile(
      jsonPath,
      JSON.stringify({
        schema_version: 1,
        pack: "incident_pack",
        title: "leak",
        slug: "leak",
        generated_at: "2026-12-29T00:00:00Z",
        hardware_profile: "dev-rtx5080",
        input: { has_log_text: true, source_paths: [], corpus: null, corpus_query: null },
        triage: null,
        brief: {
          root_cause_hypotheses: [],
          affected_surfaces: [],
          timeline_clues: [],
          next_checks: [],
          evidence: [],
          weak: false,
          coverage_notes: [],
          corpus_used: null,
        },
        artifact: { markdown_path: mdPath, json_path: jsonPath },
        steps: [],
      }),
      "utf8",
    );

    await expect(
      handleArtifactExportToPath(
        {
          pack: "incident_pack",
          slug: "leak",
          target_path: join(safeDir, "out.md"),
          allowed_roots: [safeDir],
        },
        makeCtx(),
      ),
    ).rejects.toMatchObject({ code: "SCHEMA_INVALID" });
  });
});

// ── 3. dbd5997c: cached allowed roots & async assertSafePathAsync ─────────

describe("dbd5997c — assertSafePath caching & non-blocking loadManifest", () => {
  let root: string;
  let corpusDir: string;
  let docsDir: string;
  let outsideDir: string;
  let origCorpusDir: string | undefined;
  let origAllowedRoots: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "oim-roots-"));
    corpusDir = join(root, "corpora");
    docsDir = join(root, "docs");
    outsideDir = join(root, "outside");
    const homeDir = join(root, "fake-home");
    await mkdir(corpusDir, { recursive: true });
    await mkdir(docsDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    // Isolate homedir() so tmpdir()-backed outsideDir is genuinely outside all allowed roots.
    fakeHome.value = homeDir;
    origCorpusDir = process.env.INTERN_CORPUS_DIR;
    origAllowedRoots = process.env.INTERN_CORPUS_ALLOWED_ROOTS;
    process.env.INTERN_CORPUS_DIR = corpusDir;
    process.env.INTERN_CORPUS_ALLOWED_ROOTS = `${docsDir}${process.platform === "win32" ? ";" : ":"}${corpusDir}`;
    clearAllowedRootsCache();
  });

  afterEach(async () => {
    fakeHome.value = null;
    clearAllowedRootsCache();
    if (origCorpusDir === undefined) delete process.env.INTERN_CORPUS_DIR;
    else process.env.INTERN_CORPUS_DIR = origCorpusDir;
    if (origAllowedRoots === undefined) delete process.env.INTERN_CORPUS_ALLOWED_ROOTS;
    else process.env.INTERN_CORPUS_ALLOWED_ROOTS = origAllowedRoots;
    await rm(root, { recursive: true, force: true });
  });

  it("caches root realpaths across repeated assertSafePath calls", async () => {
    const file = join(docsDir, "a.md");
    await writeFile(file, "hello", "utf8");

    realpathSyncCounter.count = 0;
    assertSafePath(file);
    const firstCalls = realpathSyncCounter.count;
    // First call resolves file (1) + roots (home + docsDir + corpusDir = 3).
    expect(firstCalls).toBeGreaterThanOrEqual(2);

    realpathSyncCounter.count = 0;
    for (let i = 0; i < 20; i++) {
      assertSafePath(file);
    }
    // Cached roots must NOT be re-resolved on every call (only the target file).
    expect(realpathSyncCounter.count).toBe(20);
  });

  it("loadManifest uses async path validation with zero blocking realpathSync calls", async () => {
    const paths: string[] = [];
    for (let i = 0; i < 25; i++) {
      const f = join(docsDir, `doc-${i}.md`);
      await writeFile(f, `doc ${i}`, "utf8");
      paths.push(f);
    }
    await writeFile(
      join(corpusDir, "many.manifest.json"),
      JSON.stringify({
        schema_version: MANIFEST_SCHEMA_VERSION,
        name: "many",
        paths,
        embed_model: "nomic-embed-text",
        embed_model_resolved: null,
        chunk_chars: 800,
        chunk_overlap: 100,
        created_at: "2026-12-29T00:00:00.000Z",
        updated_at: "2026-12-29T00:00:00.000Z",
        completed_at: "2026-12-29T00:00:00.000Z",
      }),
      "utf8",
    );

    clearAllowedRootsCache();
    realpathSyncCounter.count = 0;
    const manifest = await loadManifest("many");
    expect(manifest?.paths).toHaveLength(25);
    expect(realpathSyncCounter.count).toBe(0);
  });

  it("assertSafePathAsync still rejects symlink/junction escapes outside INTERN_CORPUS_ALLOWED_ROOTS", async () => {
    const linkDir = join(docsDir, "escape");
    await createDirLink(outsideDir, linkDir);
    await expect(assertSafePathAsync(join(linkDir, "secret.md"))).rejects.toMatchObject({
      code: "SCHEMA_INVALID",
    });
  });

  it("assertSafePathAsync rejects symlinked directories for non-existent target files (dangling/future path)", async () => {
    const linkDir = join(docsDir, "future-escape");
    await createDirLink(outsideDir, linkDir);
    await expect(assertSafePathAsync(join(linkDir, "does-not-exist-yet.md"))).rejects.toMatchObject({
      code: "SCHEMA_INVALID",
    });
  });
});

// ── 4. 3e6ae187: corpus + lazy BM25 LexicalIndex cache ────────────────────

describe("3e6ae187 — bounded corpus + BM25 LexicalIndex cache", () => {
  let corpusDir: string;
  let origCorpusDir: string | undefined;

  beforeEach(async () => {
    corpusDir = await mkdtemp(join(tmpdir(), "oim-cache-"));
    origCorpusDir = process.env.INTERN_CORPUS_DIR;
    process.env.INTERN_CORPUS_DIR = corpusDir;
    clearCorpusCache();
  });

  afterEach(async () => {
    clearCorpusCache();
    if (origCorpusDir === undefined) delete process.env.INTERN_CORPUS_DIR;
    else process.env.INTERN_CORPUS_DIR = origCorpusDir;
    await rm(corpusDir, { recursive: true, force: true });
  });

  it("reuses cached corpus snapshot and prebuilt BM25 index across search & answer queries", async () => {
    const ctx = makeCtx();
    const embedModel = ctx.tiers.embed;
    await saveCorpus(makeCorpusFixture("perf", 200, embedModel, "alpha"));

    // First load: cache miss; no lexical index yet until a lexical-bearing search runs.
    const first = await loadCorpus("perf");
    expect(first).not.toBeNull();
    expect(getCachedLexicalIndex(first!)).toBeNull();
    expect(getCorpusCacheStats()).toMatchObject({ entries: 1, hits: 0, misses: 1 });

    // First lexical search builds and attaches the BM25 index.
    const hits1 = await searchCorpus({
      corpus: first!,
      query: "alpha symlink",
      model: embedModel,
      mode: "lexical",
      client: ctx.client,
    });
    expect(hits1.length).toBeGreaterThan(0);
    const idx1 = getCachedLexicalIndex(first!);
    expect(idx1).not.toBeNull();

    // Repeated handleCorpusSearch and handleCorpusAnswer hit the cached corpus AND reuse the exact BM25 index.
    const searchEnv = await handleCorpusSearch(
      { corpus: "perf", query: "alpha runtime", mode: "lexical", top_k: 5 },
      ctx,
    );
    expect(searchEnv.result.hits.length).toBeGreaterThan(0);

    const answerEnv = await handleCorpusAnswer(
      { corpus: "perf", question: "alpha safety", mode: "lexical", top_k: 3 },
      ctx,
    );
    expect(answerEnv.result.abstained).toBe(false);

    const second = await loadCorpus("perf");
    expect(second).toBe(first);
    expect(getCachedLexicalIndex(second!)).toBe(idx1);
    expect(getCorpusCacheStats()).toMatchObject({ entries: 1, hits: 3, misses: 1 });
  });

  it("freezes cached corpus snapshots to prevent caller mutation", async () => {
    const ctx = makeCtx();
    await saveCorpus(makeCorpusFixture("immut", 5, ctx.tiers.embed));
    const loaded = (await loadCorpus("immut"))!;
    expect(Object.isFrozen(loaded)).toBe(true);
    expect(Object.isFrozen(loaded.chunks)).toBe(true);
    expect(Object.isFrozen(loaded.titles)).toBe(true);
    expect(() => {
      (loaded.chunks as unknown[]).push({});
    }).toThrow(TypeError);
  });

  it("invalidates cache immediately when saveCorpus writes or when disk mtime/size changes", async () => {
    const ctx = makeCtx();
    const embedModel = ctx.tiers.embed;
    await saveCorpus(makeCorpusFixture("mut", 10, embedModel, "alpha"));

    const v1 = (await loadCorpus("mut"))!;
    await searchCorpus({
      corpus: v1,
      query: "alpha",
      model: embedModel,
      mode: "lexical",
      client: ctx.client,
    });
    const idx1 = getCachedLexicalIndex(v1);
    expect(idx1).not.toBeNull();

    // Update via saveCorpus — must invalidate immediately.
    await saveCorpus(makeCorpusFixture("mut", 12, embedModel, "beta"));
    const v2 = (await loadCorpus("mut"))!;
    expect(v2).not.toBe(v1);
    expect(v2.chunks).toHaveLength(12);
    expect(getCachedLexicalIndex(v2)).toBeNull();

    // External disk overwrite with bumped mtime — must also invalidate.
    const file = corpusPath("mut");
    const updated = makeCorpusFixture("mut", 12, embedModel, "gamma");
    await writeFile(file, JSON.stringify(updated), "utf8");
    const future = new Date(Date.now() + 5_000);
    await utimes(file, future, future);

    const v3 = (await loadCorpus("mut"))!;
    expect(v3).not.toBe(v2);
    expect(v3.chunks[0].text).toContain("gamma");
  });
});
