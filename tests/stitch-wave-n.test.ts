/**
 * Regression suite for Wave N Stitch Loop P2 fixes:
 *   1. 0c44f909 — Inverted postings index in LexicalIndex / scoreLexical
 *                 (eliminates O(N_chunks) full-corpus linear scan per query).
 *   2. 935611c4 — Bounded-concurrency path validation in loadManifest and
 *                 single-pass concurrent file scanning in indexCorpus.
 *   3. e02e2099 — Single-load handleCorpusHealth (via listCorpusNames) and
 *                 concurrent source-file stat in detailed mode.
 *   4. f6688bb3 — Colab-aware handleDoctor (no localhost probe or bogus pull
 *                 warnings), dead/preempted worker eviction in ColabInternClient,
 *                 and colab_config_error in CLI `doctor --json`.
 *   5. 91db408b — End-to-end MCP client cancellation signal propagation via
 *                 CorrelationContext into runWithTimeoutAndFallback,
 *                 embedWithTimeout, and runBatch.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm, writeFile, mkdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { fakeHome } = vi.hoisted(() => ({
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
import type { ColabExecResult, ColabExecutor } from "@mcptoolshop/colab-compute";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { buildLexicalIndex, scoreLexical } from "../src/corpus/lexical.js";
import {
  clearAllowedRootsCache,
  loadManifest,
  MANIFEST_SCHEMA_VERSION,
  manifestPath,
  saveManifest,
} from "../src/corpus/manifest.js";
import { indexCorpus } from "../src/corpus/indexer.js";
import {
  clearCorpusCache,
  getCorpusCacheStats,
  listCorpusNames,
  type CorpusChunk,
} from "../src/corpus/storage.js";
import { handleCorpusHealth } from "../src/tools/corpusHealth.js";
import { ColabInternClient, loadColabConfig } from "../src/colab.js";
import { handleDoctor } from "../src/tools/doctor.js";
import { createServer, __cliInternals } from "../src/index.js";
import { withRunContext, mintRunId } from "../src/runContext.js";
import { runWithTimeoutAndFallback } from "../src/guardrails/timeouts.js";
import { embedWithTimeout } from "../src/guardrails/embedTimeout.js";
import { runBatch } from "../src/tools/batch.js";
import { InternError } from "../src/errors.js";
import { NullLogger } from "../src/observability.js";
import { PROFILES } from "../src/profiles.js";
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

function makeChunk(overrides: Partial<CorpusChunk> & { id: string; path: string; text: string }): CorpusChunk {
  return {
    file_hash: "sha256:abc",
    file_mtime: "2027-01-01T00:00:00.000Z",
    chunk_index: 0,
    char_start: 0,
    char_end: overrides.text.length,
    vector: [1, 0, 0, 0],
    heading_path: [],
    chunk_type: "paragraph",
    ...overrides,
  };
}

function makeStubClient(overrides: Partial<OllamaClient> = {}): OllamaClient {
  return {
    async generate(req: GenerateRequest): Promise<GenerateResponse> {
      return {
        model: req.model,
        response: JSON.stringify({ label: "bug", confidence: 0.95 }),
        done: true,
        prompt_eval_count: 10,
        eval_count: 5,
      };
    },
    async chat(req: ChatRequest): Promise<ChatResponse> {
      return {
        model: req.model,
        message: { role: "assistant", content: "ok" },
        done: true,
        prompt_eval_count: 10,
        eval_count: 5,
      };
    },
    async embed(req: EmbedRequest): Promise<EmbedResponse> {
      const inputs = Array.isArray(req.input) ? req.input : [req.input];
      return {
        model: req.model,
        embeddings: inputs.map(() => [0.5, 0.5, 0.5, 0.5]),
      };
    },
    async residency(): Promise<Residency | null> {
      return null;
    },
    async probe() {
      return { ok: true };
    },
    ...overrides,
  };
}

function makeRunCtx(client: OllamaClient, logger = new NullLogger()): RunContext & { logger: NullLogger } {
  return {
    client,
    tiers: PROFILES["dev-rtx5080"].tiers,
    timeouts: PROFILES["dev-rtx5080"].timeouts,
    hardwareProfile: "dev-rtx5080",
    logger,
  };
}

function extractSentinelAndRespond(stdin: string | undefined, responseObj: unknown): string {
  const startMatch = stdin?.match(/__CC_START_[0-9a-f]+__/);
  const endMatch = stdin?.match(/__CC_END_[0-9a-f]+__/);
  if (!startMatch || !endMatch) {
    throw new Error("Expected colab-compute sentinel markers in stdin");
  }
  return `${startMatch[0]}${JSON.stringify(responseObj)}${endMatch[0]}\n`;
}

function decodeColabPayload(stdin: string | undefined): Record<string, unknown> {
  const m = stdin?.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
  if (!m?.[1]) return {};
  const parsed = JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as unknown;
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

// ── 1. [0c44f909] Inverted postings index in LexicalIndex ───────────────

describe("0c44f909 — inverted postings index for lexical BM25", () => {
  it("builds per-field postings and scores multi-field matches deterministically", () => {
    const chunks: CorpusChunk[] = [
      makeChunk({
        id: "c-0",
        path: "/docs/b.md",
        chunk_index: 0,
        text: "unrelated filler text about gardening",
        heading_path: ["Intro"],
      }),
      makeChunk({
        id: "c-1",
        path: "/docs/alpha-guide.md",
        chunk_index: 0,
        text: "alpha protocol details and alpha verification",
        heading_path: ["Alpha Architecture"],
      }),
      makeChunk({
        id: "c-2",
        path: "/docs/a.md",
        chunk_index: 1,
        text: "alpha mentioned once in body",
        heading_path: ["Notes"],
      }),
      makeChunk({
        id: "c-3",
        path: "/docs/a.md",
        chunk_index: 0,
        text: "alpha mentioned once in body",
        heading_path: ["Notes"],
      }),
    ];

    const index = buildLexicalIndex(chunks, {
      "/docs/alpha-guide.md": "Alpha Guide",
    });

    expect(index.postings.title.get("alpha")).toEqual([{ docIdx: 1, tf: 1 }]);
    expect(index.postings.heading.get("alpha")).toEqual([{ docIdx: 1, tf: 1 }]);
    expect(index.postings.body.get("alpha")).toHaveLength(3);

    const results = scoreLexical("alpha protocol", index);
    expect(results.map((r) => r.chunkId)).toEqual(["c-1", "c-3", "c-2"]);
    expect(results[0].fieldScores.title).toBeGreaterThan(0);
    expect(results[0].fieldScores.heading).toBeGreaterThan(0);
    expect(results[0].fieldScores.path).toBeGreaterThan(0);
    expect(results[0].fieldScores.body).toBeGreaterThan(0);
    expect(results[0].matchedTerms).toEqual(["alpha", "protocol"]);
    // Tie-break on identical body scores: (path asc, chunk_index asc)
    expect(results[1].score).toBe(results[2].score);
    expect(results[1].chunkIndex).toBe(0);
    expect(results[2].chunkIndex).toBe(1);
  });

  it("preserves raw body fieldScores in title_path mode while skipping body-only chunks", () => {
    const chunks: CorpusChunk[] = [
      makeChunk({
        id: "body-only",
        path: "/docs/other.md",
        text: "quantum entanglement appears only in body",
      }),
      makeChunk({
        id: "title-and-body",
        path: "/docs/quantum.md",
        text: "quantum entanglement also appears in body",
      }),
    ];
    const index = buildLexicalIndex(chunks, {
      "/docs/quantum.md": "Quantum Reference",
    });

    const results = scoreLexical("quantum entanglement", index, { weights: { body: 0 } });
    expect(results).toHaveLength(1);
    expect(results[0].chunkId).toBe("title-and-body");
    expect(results[0].fieldScores.title).toBeGreaterThan(0);
    expect(results[0].fieldScores.body).toBeGreaterThan(0);
    expect(results[0].matchedTerms).toEqual(["entanglement", "quantum"]);
  });

  it("returns empty array when all weights are zero or no terms match postings", () => {
    const index = buildLexicalIndex(
      [makeChunk({ id: "c-0", path: "/docs/x.md", text: "hello world" })],
      {},
    );
    expect(
      scoreLexical("hello", index, { weights: { title: 0, heading: 0, path: 0, body: 0 } }),
    ).toEqual([]);
    expect(scoreLexical("nonexistentterm", index)).toEqual([]);
  });
});

// ── 2 & 3. [935611c4] & [e02e2099] Manifest/Indexer concurrency + Health single-load ──

describe("935611c4 & e02e2099 — concurrent manifest/index scans and single-load corpusHealth", () => {
  let tempRoot: string;
  let tempCorpusDir: string;
  let tempSourceDir: string;
  let outsideDir: string;
  let origCorpusDir: string | undefined;
  let origAllowed: string | undefined;
  const MODEL = "nomic-embed-text";

  beforeEach(async () => {
    origCorpusDir = process.env.INTERN_CORPUS_DIR;
    origAllowed = process.env.INTERN_CORPUS_ALLOWED_ROOTS;
    tempRoot = await mkdtemp(join(tmpdir(), "intern-waven-"));
    tempCorpusDir = join(tempRoot, "corpora");
    tempSourceDir = join(tempRoot, "src");
    outsideDir = await mkdtemp(join(tmpdir(), "intern-waven-outside-"));
    await writeFile(join(outsideDir, "secret.md"), "# Secret\nOutside allowed roots.", "utf8");
    process.env.INTERN_CORPUS_DIR = tempCorpusDir;
    process.env.INTERN_CORPUS_ALLOWED_ROOTS = tempSourceDir;
    fakeHome.value = tempSourceDir;
    clearAllowedRootsCache();
    clearCorpusCache();
  });

  afterEach(async () => {
    fakeHome.value = null;
    if (origCorpusDir === undefined) delete process.env.INTERN_CORPUS_DIR;
    else process.env.INTERN_CORPUS_DIR = origCorpusDir;
    if (origAllowed === undefined) delete process.env.INTERN_CORPUS_ALLOWED_ROOTS;
    else process.env.INTERN_CORPUS_ALLOWED_ROOTS = origAllowed;
    clearAllowedRootsCache();
    clearCorpusCache();
    await rm(tempRoot, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  it("loadManifest validates many paths concurrently and fails deterministically on earliest unsafe path", async () => {
    await mkdir(tempSourceDir, { recursive: true });
    const files: string[] = [];
    for (let i = 0; i < 24; i++) {
      const p = join(tempSourceDir, `doc-${String(i).padStart(2, "0")}.md`);
      await writeFile(p, `# Doc ${i}\nContent ${i}`, "utf8");
      files.push(p);
    }

    await saveManifest({
      schema_version: MANIFEST_SCHEMA_VERSION,
      name: "many",
      paths: files,
      embed_model: MODEL,
      embed_model_resolved: MODEL,
      chunk_chars: 800,
      chunk_overlap: 100,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    });

    const loaded = await loadManifest("many");
    expect(loaded).not.toBeNull();
    expect(loaded!.paths).toHaveLength(24);

    // Inject two out-of-roots paths into the manifest on disk and verify
    // deterministic rejection naming the earliest invalid path.
    const badFirst = join(outsideDir, "bad-first.md");
    const badSecond = join(outsideDir, "bad-second.md");
    const tampered = [...files];
    tampered[3] = badFirst;
    tampered[18] = badSecond;
    await writeFile(
      manifestPath("many"),
      JSON.stringify({ ...loaded!, paths: tampered }, null, 2),
      "utf8",
    );

    await expect(loadManifest("many")).rejects.toThrow(badFirst);
  });

  it("indexCorpus scans many files concurrently in deterministic order while isolating unsafe & missing paths", async () => {
    await mkdir(tempSourceDir, { recursive: true });
    const validFiles: string[] = [];
    for (let i = 0; i < 20; i++) {
      const p = join(tempSourceDir, `f-${String(i).padStart(2, "0")}.md`);
      await writeFile(p, `# File ${i}\nBody paragraph for file ${i}.`, "utf8");
      validFiles.push(p);
    }
    const missingUnderRoot = join(tempSourceDir, "does-not-exist.md");
    const outsidePath = join(outsideDir, "secret.md");

    let embedCalls = 0;
    const client = makeStubClient({
      async embed(req: EmbedRequest): Promise<EmbedResponse> {
        embedCalls += 1;
        const inputs = Array.isArray(req.input) ? req.input : [req.input];
        return { model: req.model, embeddings: inputs.map(() => [0.25, 0.75, 0, 0]) };
      },
    });

    const report1 = await indexCorpus({
      name: "concurrent",
      paths: [validFiles[0], ...validFiles, outsidePath, missingUnderRoot],
      model: MODEL,
      client,
    });

    expect(report1.documents).toBe(20);
    expect(report1.newly_embedded_chunks).toBeGreaterThanOrEqual(20);
    expect(report1.failed_paths.map((f) => f.path)).toEqual([outsidePath, missingUnderRoot]);

    const manifest = await loadManifest("concurrent");
    expect(manifest).not.toBeNull();
    // Outside-roots path must NOT enter manifest.paths; missing path under root stays.
    expect(manifest!.paths).not.toContain(outsidePath);
    expect(manifest!.paths).toContain(missingUnderRoot);

    // Second run with unchanged valid files reuses 100% of chunks with 0 new embeds.
    const embedsBefore = embedCalls;
    const report2 = await indexCorpus({
      name: "concurrent",
      paths: validFiles,
      model: MODEL,
      client,
    });
    expect(report2.reused_chunks).toBe(report1.chunks);
    expect(report2.newly_embedded_chunks).toBe(0);
    expect(embedCalls).toBe(embedsBefore);
  });

  it("listCorpusNames filters manifests and invalid names without loading payloads", async () => {
    await mkdir(tempCorpusDir, { recursive: true });
    await writeFile(join(tempCorpusDir, "alpha.json"), "{}", "utf8");
    await writeFile(join(tempCorpusDir, "alpha.manifest.json"), "{}", "utf8");
    await writeFile(join(tempCorpusDir, "bad name.json"), "{}", "utf8");
    await writeFile(join(tempCorpusDir, "notes.txt"), "hi", "utf8");

    const names = await listCorpusNames();
    expect(names).toEqual(["alpha"]);
    expect(getCorpusCacheStats().misses).toBe(0);
  });

  it("handleCorpusHealth loads each corpus once in all-corpora and single-name modes", async () => {
    await mkdir(tempSourceDir, { recursive: true });
    const client = makeStubClient();
    for (const name of ["c1", "c2", "c3"]) {
      const p = join(tempSourceDir, `${name}.md`);
      await writeFile(p, `# ${name}\nHello from ${name}`, "utf8");
      await indexCorpus({ name, paths: [p], model: MODEL, client });
    }

    clearCorpusCache();
    const allEnv = await handleCorpusHealth({}, makeRunCtx(client));
    expect(allEnv.result.corpora.map((c) => c.name)).toEqual(["c1", "c2", "c3"]);
    // Single-load guarantee: 3 misses, 0 hits (never double-loaded via listCorpora).
    expect(getCorpusCacheStats()).toMatchObject({ misses: 3, hits: 0 });

    clearCorpusCache();
    const singleEnv = await handleCorpusHealth({ name: "c2" }, makeRunCtx(client));
    expect(singleEnv.result.corpora).toHaveLength(1);
    expect(singleEnv.result.corpora[0].name).toBe("c2");
    // Single-name mode loads the target corpus exactly once.
    expect(getCorpusCacheStats()).toMatchObject({ misses: 1, hits: 0 });
  });

  it("handleCorpusHealth detailed mode stats source files concurrently and handles missing files", async () => {
    await mkdir(tempSourceDir, { recursive: true });
    const paths: string[] = [];
    for (let i = 0; i < 6; i++) {
      const p = join(tempSourceDir, `src-${i}.md`);
      await writeFile(p, `# Source ${i}\nBody ${i}`, "utf8");
      paths.push(p);
    }
    const client = makeStubClient();
    await indexCorpus({ name: "detail", paths, model: MODEL, client });
    await unlink(paths[2]);

    const env = await handleCorpusHealth({ name: "detail", detailed: true }, makeRunCtx(client));
    const entry = env.result.corpora[0];
    expect(entry.paths).toHaveLength(6);
    const missingRow = entry.paths!.find((r) => r.path === paths[2]);
    expect(missingRow?.mtime).toBeNull();
    expect(missingRow?.staleness_days).toBeNull();
    const presentRow = entry.paths!.find((r) => r.path === paths[0]);
    expect(presentRow?.mtime).not.toBeNull();
    expect(presentRow?.staleness_days).toBe(0);
  });
});

// ── 4. [f6688bb3] Colab doctor, dead-worker eviction & CLI JSON error ───

describe("f6688bb3 — Colab doctor, dead-worker eviction, and CLI colab_config_error", () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it("handleDoctor with ColabInternClient never probes localhost and reports healthy without bogus pull warnings", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("localhost fetch must never be called for Colab provider");
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const executor: ColabExecutor = async (args): Promise<ColabExecResult> => {
      if (args[0] === "usage") {
        return {
          code: 0,
          stdout: "Current balance: 120.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 0\n",
          stderr: "",
        };
      }
      if (args[0] === "sessions") {
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const cfg = loadColabConfig({ INTERN_PROVIDER: "colab", INTERN_COLAB_GPU: "T4" })!;
    const client = new ColabInternClient(cfg, { executor, warn: () => {} });
    const env = await handleDoctor({}, makeRunCtx(client));

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(env.result.ollama.reachable).toBe(true);
    expect(env.result.ollama.host).toBe("colab:T4");
    expect(env.result.models.missing).toEqual([]);
    expect(env.result.models.suggested_pulls).toEqual([]);
    expect(env.result.colab).toMatchObject({ provider: "colab", activeWorkers: 0 });
    expect(env.result.healthy).toBe(true);
    expect(env.warnings).toBeUndefined();
  });

  it("handleDoctor reads pulled/loaded models from active Colab worker and emits Colab warning when unreachable", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("localhost fetch must never be called for Colab provider");
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    let failUsage = false;
    const executor: ColabExecutor = async (args, execOpts): Promise<ColabExecResult> => {
      if (args[0] === "usage") {
        if (failUsage) return { code: 1, stdout: "", stderr: "not logged in" };
        return {
          code: 0,
          stdout: "Current balance: 50.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 1\n",
          stderr: "",
        };
      }
      if (args[0] === "sessions") {
        return { code: 0, stdout: "ollama-intern  T4  Standard  IDLE\n", stderr: "" };
      }
      if (args[0] === "exec") {
        const payload = decodeColabPayload(execOpts?.stdin);
        if (!("path" in payload)) {
          return { code: 0, stdout: extractSentinelAndRespond(execOpts?.stdin, { ok: true }), stderr: "" };
        }
        if (payload.path === "/api/generate") {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(execOpts?.stdin, {
              status: 200,
              body: { model: "qwen3:8b", response: "hi", done: true },
            }),
            stderr: "",
          };
        }
        if (payload.path === "/api/tags") {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(execOpts?.stdin, {
              status: 200,
              body: { models: [{ name: "qwen3:8b" }] },
            }),
            stderr: "",
          };
        }
        if (payload.path === "/api/ps") {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(execOpts?.stdin, {
              status: 200,
              body: { models: [{ name: "qwen3:8b", size: 100, size_vram: 100 }] },
            }),
            stderr: "",
          };
        }
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const cfg = loadColabConfig({ INTERN_PROVIDER: "colab" })!;
    const client = new ColabInternClient(cfg, { executor, warn: () => {} });
    await client.generate({ model: "qwen3:8b", prompt: "warm" });

    const okEnv = await handleDoctor({}, makeRunCtx(client));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(okEnv.result.healthy).toBe(true);
    expect(okEnv.result.models.pulled).toEqual(["qwen3:8b"]);
    expect(okEnv.result.models.loaded).toEqual(["qwen3:8b"]);

    failUsage = true;
    const badEnv = await handleDoctor({}, makeRunCtx(client));
    expect(badEnv.result.healthy).toBe(false);
    expect(badEnv.warnings?.some((w) => /colab login/i.test(w))).toBe(true);
    expect(badEnv.warnings?.some((w) => /ollama serve/i.test(w))).toBe(false);
  });

  it("ColabInternClient evicts dead/preempted workers on EXEC_FAILED and re-provisions on next call", async () => {
    let bootstrapCount = 0;
    let failNextInfer = false;
    const warnings: string[] = [];

    const executor: ColabExecutor = async (args, execOpts): Promise<ColabExecResult> => {
      if (args[0] === "usage") {
        return {
          code: 0,
          stdout: "Current balance: 99.00 compute units\nUsage rate: 0.00/hr\nActive assignments: 1\n",
          stderr: "",
        };
      }
      if (args[0] === "sessions") {
        return { code: 0, stdout: "ollama-intern  T4  Standard  IDLE\n", stderr: "" };
      }
      if (args[0] === "exec") {
        const payload = decodeColabPayload(execOpts?.stdin);
        if (!("path" in payload)) {
          bootstrapCount += 1;
          return { code: 0, stdout: extractSentinelAndRespond(execOpts?.stdin, { ok: true }), stderr: "" };
        }
        if (failNextInfer) {
          failNextInfer = false;
          return { code: 1, stdout: "", stderr: "runtime preempted / disconnected" };
        }
        if (payload.path === "/api/generate") {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(execOpts?.stdin, {
              status: 200,
              body: { model: "qwen3:8b", response: `ok-boot-${bootstrapCount}`, done: true },
            }),
            stderr: "",
          };
        }
        if (payload.path === "/api/chat") {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(execOpts?.stdin, {
              status: 200,
              body: { model: "qwen3:8b", message: { role: "assistant", content: `chat-${bootstrapCount}` } },
            }),
            stderr: "",
          };
        }
        if (payload.path === "/api/embed") {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(execOpts?.stdin, {
              status: 200,
              body: { model: "nomic-embed-text", embeddings: [[0.5, 0.5]] },
            }),
            stderr: "",
          };
        }
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const cfg = loadColabConfig({ INTERN_PROVIDER: "colab" })!;
    const client = new ColabInternClient(cfg, { executor, warn: (w) => warnings.push(w) });

    // Call 1: provisions & bootstraps worker.
    const r1 = await client.generate({ model: "qwen3:8b", prompt: "one" });
    expect(r1.response).toBe("ok-boot-1");
    expect(client.status().activeWorkers).toBe(1);

    // Call 2: preempted VM fails exec -> dead worker is evicted.
    failNextInfer = true;
    await expect(client.generate({ model: "qwen3:8b", prompt: "two" })).rejects.toMatchObject({
      code: "OLLAMA_UNREACHABLE",
    });
    expect(client.status().activeWorkers).toBe(0);
    expect(warnings.some((w) => /evicted dead Colab worker/i.test(w))).toBe(true);

    // Call 3: re-provisions a fresh worker and succeeds.
    const r3 = await client.generate({ model: "qwen3:8b", prompt: "three" });
    expect(r3.response).toBe("ok-boot-2");
    expect(client.status().activeWorkers).toBe(1);

    // Also verify chat and embed evict dead workers cleanly.
    failNextInfer = true;
    await expect(
      client.chat({ model: "qwen3:8b", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toBeInstanceOf(InternError);
    expect(client.status().activeWorkers).toBe(0);

    const cOk = await client.chat({ model: "qwen3:8b", messages: [{ role: "user", content: "hi" }] });
    expect(cOk.message.content).toBe("chat-3");

    failNextInfer = true;
    await expect(client.embed({ model: "nomic-embed-text", input: "x" })).rejects.toBeInstanceOf(
      InternError,
    );
    expect(client.status().activeWorkers).toBe(0);
  });

  it("CLI doctor --json emits colab_config_error and exits 1 under --fail-unhealthy when INTERN_COLAB_GPU is invalid", async () => {
    const origProvider = process.env.INTERN_PROVIDER;
    const origGpu = process.env.INTERN_COLAB_GPU;
    const origHost = process.env.OLLAMA_HOST;
    process.env.INTERN_PROVIDER = "colab";
    process.env.INTERN_COLAB_GPU = "INVALID_GPU_XYZ";
    process.env.OLLAMA_HOST = "http://127.0.0.1:1";

    const logs: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((msg: unknown) => {
      logs.push(String(msg));
    });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const code = await __cliInternals.runCliDoctor(["--json", "--fail-unhealthy"]);
      expect(code).toBe(1);
      const parsed = JSON.parse(logs.join("\n")) as {
        colab_config_error?: string;
        warnings?: string[];
      };
      expect(parsed.colab_config_error).toContain("INVALID_GPU_XYZ");
      expect(parsed.warnings?.some((w) => w.startsWith("Colab config error"))).toBe(true);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
      if (origProvider === undefined) delete process.env.INTERN_PROVIDER;
      else process.env.INTERN_PROVIDER = origProvider;
      if (origGpu === undefined) delete process.env.INTERN_COLAB_GPU;
      else process.env.INTERN_COLAB_GPU = origGpu;
      if (origHost === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = origHost;
    }
  });
});

// ── 5. [91db408b] MCP client cancellation signal propagation ────────────

describe("91db408b — MCP client cancellation signals abort runners, embeds, and batches", () => {
  it("runWithTimeoutAndFallback aborts on client signal without logging timeout or falling back", async () => {
    const logger = new NullLogger();
    const ac = new AbortController();
    let attempts = 0;

    const promise = withRunContext(
      { run_id: mintRunId(), started_at: new Date().toISOString(), signal: ac.signal },
      () =>
        runWithTimeoutAndFallback({
          tool: "ollama_classify",
          tier: "deep",
          logger,
          allowFallback: true,
          timeoutOverrideMs: { deep: 30_000, workhorse: 30_000, instant: 30_000 },
          run: async (_tier, signal) => {
            attempts += 1;
            return new Promise<string>((_resolve, reject) => {
              signal.addEventListener("abort", () => {
                const e = new Error("aborted");
                e.name = "AbortError";
                reject(e);
              });
            });
          },
        }),
    );

    ac.abort("client disconnected");
    await expect(promise).rejects.toMatchObject({
      code: "OLLAMA_TIMEOUT",
      message: expect.stringMatching(/cancelled by client/i),
    });
    expect(attempts).toBe(1);
    expect(logger.events.filter((e) => e.kind === "timeout" || e.kind === "fallback")).toHaveLength(0);

    // Pre-aborted signal fails before invoking run().
    await expect(
      withRunContext(
        { run_id: mintRunId(), started_at: new Date().toISOString(), signal: ac.signal },
        () =>
          runWithTimeoutAndFallback({
            tool: "ollama_classify",
            tier: "instant",
            logger,
            run: async () => {
              attempts += 1;
              return "unreachable";
            },
          }),
      ),
    ).rejects.toMatchObject({ code: "OLLAMA_TIMEOUT" });
    expect(attempts).toBe(1);
  });

  it("embedWithTimeout aborts promptly on pre-aborted and mid-flight client signals", async () => {
    const logger = new NullLogger();
    const preAborted = new AbortController();
    preAborted.abort();

    let embedCalls = 0;
    const client = makeStubClient({
      async embed(_req, signal) {
        embedCalls += 1;
        return new Promise<EmbedResponse>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        });
      },
    });

    await expect(
      withRunContext(
        { run_id: mintRunId(), started_at: new Date().toISOString(), signal: preAborted.signal },
        () => embedWithTimeout(client, { model: "nomic-embed-text", input: "x" }, 30_000, { logger }),
      ),
    ).rejects.toMatchObject({ code: "OLLAMA_TIMEOUT" });
    expect(embedCalls).toBe(0);

    const midAc = new AbortController();
    const midPromise = withRunContext(
      { run_id: mintRunId(), started_at: new Date().toISOString(), signal: midAc.signal },
      () => embedWithTimeout(client, { model: "nomic-embed-text", input: "x" }, 30_000, { logger }),
    );
    midAc.abort();
    await expect(midPromise).rejects.toMatchObject({ code: "OLLAMA_TIMEOUT" });
    expect(embedCalls).toBe(1);
    expect(logger.events.filter((e) => e.kind === "timeout")).toHaveLength(0);
  });

  it("runBatch stops immediately on client cancellation and skips remaining items", async () => {
    const ac = new AbortController();
    const seenItems: string[] = [];

    const client = makeStubClient({
      async generate(req, signal) {
        seenItems.push(req.prompt);
        if (seenItems.length === 1) {
          // Cancel while item 1 is in flight.
          ac.abort();
          return new Promise<GenerateResponse>((_resolve, reject) => {
            if (signal?.aborted) {
              const e = new Error("aborted");
              e.name = "AbortError";
              reject(e);
              return;
            }
            signal?.addEventListener("abort", () => {
              const e = new Error("aborted");
              e.name = "AbortError";
              reject(e);
            });
          });
        }
        return { model: req.model, response: "ok", done: true };
      },
    });

    await expect(
      withRunContext(
        { run_id: mintRunId(), started_at: new Date().toISOString(), signal: ac.signal },
        () =>
          runBatch({
            tool: "ollama_classify",
            tier: "instant",
            ctx: makeRunCtx(client),
            items: [{ id: "1" }, { id: "2" }, { id: "3" }, { id: "4" }],
            build: (item, _tier, model) => ({ model, prompt: item.id }),
            parse: (raw) => raw,
          }),
      ),
    ).rejects.toMatchObject({ code: "OLLAMA_TIMEOUT" });

    expect(seenItems).toEqual(["1"]);

    // Pre-aborted batch runs zero items.
    await expect(
      withRunContext(
        { run_id: mintRunId(), started_at: new Date().toISOString(), signal: ac.signal },
        () =>
          runBatch({
            tool: "ollama_classify",
            tier: "instant",
            ctx: makeRunCtx(client),
            items: [{ id: "a" }, { id: "b" }],
            build: (item, _tier, model) => ({ model, prompt: item.id }),
            parse: (raw) => raw,
          }),
      ),
    ).rejects.toMatchObject({ code: "OLLAMA_TIMEOUT" });
    expect(seenItems).toEqual(["1"]);
  });

  it("createServer propagates MCP notifications/cancelled via extra.signal and short-circuits pre-aborted calls", async () => {
    const startedItems: string[] = [];
    let releaseFirstItem!: () => void;
    const firstItemStarted = new Promise<void>((resolve) => {
      releaseFirstItem = resolve;
    });

    const client = makeStubClient({
      async generate(req, signal) {
        startedItems.push(req.prompt);
        releaseFirstItem();
        return new Promise<GenerateResponse>((_resolve, reject) => {
          if (signal?.aborted) {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
            return;
          }
          signal?.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        });
      },
    });

    const server = createServer(makeRunCtx(client));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);

    const mcpClient = new Client({ name: "cancel-test", version: "1.0.0" });
    await mcpClient.connect(clientTransport);

    try {
      const ac = new AbortController();
      const callPromise = mcpClient.callTool(
        {
          name: "ollama_classify",
          arguments: {
            items: [
              { id: "i1", text: "first item" },
              { id: "i2", text: "second item" },
              { id: "i3", text: "third item" },
            ],
            labels: ["bug", "feature"],
          },
        },
        undefined,
        { signal: ac.signal },
      );

      await firstItemStarted;
      ac.abort();

      await expect(callPromise).rejects.toThrow();
      // Give the server a tick to process notifications/cancelled.
      await new Promise((r) => setTimeout(r, 25));
      // Only item 1 started; items 2 and 3 were never executed.
      expect(startedItems).toHaveLength(1);
    } finally {
      await mcpClient.close();
      await server.close();
    }

    // Also verify server-side pre-aborted extra.signal short-circuit directly.
    const registered = (
      server as unknown as {
        _registeredTools?: Record<
          string,
          {
            handler?: (args: unknown, extra: { signal?: AbortSignal }) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
            callback?: (args: unknown, extra: { signal?: AbortSignal }) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
          }
        >;
      }
    )._registeredTools?.["ollama_classify"];
    const invokeTool = registered?.handler ?? registered?.callback;
    expect(typeof invokeTool).toBe("function");
    if (invokeTool) {
      const preAc = new AbortController();
      preAc.abort();
      const countBefore = startedItems.length;
      const res = await invokeTool(
        { text: "never run", labels: ["bug", "feature"] },
        { signal: preAc.signal },
      );
      expect(res.isError).toBe(true);
      expect(JSON.parse(res.content[0].text)).toMatchObject({ code: "OLLAMA_TIMEOUT" });
      expect(startedItems.length).toBe(countBefore);
    }
  });
});
