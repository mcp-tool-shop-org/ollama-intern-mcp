import { describe, it, expect } from "vitest";
import type { ColabExecResult, ColabExecutor } from "@mcptoolshop/colab-compute";
import {
  ColabInternClient,
  isColabProviderEnabled,
  loadColabConfig,
} from "../src/colab.js";
import { InternError } from "../src/errors.js";
import { detectEnvOverrides, loadProfile, PROFILES } from "../src/profiles.js";

function extractSentinelAndRespond(stdin: string | undefined, responseObj: unknown): string {
  const startMatch = stdin?.match(/__CC_START_[0-9a-f]+__/);
  const endMatch = stdin?.match(/__CC_END_[0-9a-f]+__/);
  if (!startMatch || !endMatch) {
    throw new Error("Expected colab-compute sentinel markers in stdin");
  }
  return `${startMatch[0]}${JSON.stringify(responseObj)}${endMatch[0]}\n`;
}

function decodePayload(stdin: string | undefined): Record<string, unknown> {
  const m = stdin?.match(/b64decode\("([A-Za-z0-9+/=]+)"\)/);
  if (!m?.[1]) return {};
  const parsed = JSON.parse(Buffer.from(m[1], "base64").toString("utf8")) as unknown;
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

interface FakeColabOpts {
  balanceCu?: number;
  failCards?: string[];
  failSecondWorkerWith412?: boolean;
  failUsageWith?: string;
  psModels?: Array<{ name: string; size?: number; size_vram?: number; expires_at?: string }>;
  tagModels?: Array<{ name: string }>;
  execErrorStatus?: number;
  execErrorBody?: string;
  failAllExec?: { code: number; stderr: string };
}

function makeFakeColabExecutor(opts: FakeColabOpts = {}) {
  const calls: string[][] = [];
  const execSessions: string[] = [];
  const activeSessions = new Map<string, string>();
  let provisionedCount = 0;

  const executor: ColabExecutor = async (args, execOpts): Promise<ColabExecResult> => {
    calls.push([...args]);
    if (args[0] === "sessions") {
      const table = [...activeSessions.entries()]
        .map(([name, card]) => `${name}  ${card}  Standard  IDLE`)
        .join("\n");
      return { code: 0, stdout: table ? `${table}\n` : "", stderr: "" };
    }
    if (args[0] === "usage") {
      if (opts.failUsageWith) {
        return { code: 1, stdout: "", stderr: opts.failUsageWith };
      }
      const bal = opts.balanceCu ?? 250.0;
      return {
        code: 0,
        stdout: `Current balance: ${bal.toFixed(2)} compute units\nUsage rate: 0.00/hr\nActive assignments: ${activeSessions.size}\n`,
        stderr: "",
      };
    }
    if (args[0] === "new") {
      const sIdx = args.indexOf("-s");
      const name = sIdx >= 0 ? args[sIdx + 1] : "ollama-intern";
      const gpuIdx = args.indexOf("--gpu");
      const card = gpuIdx >= 0 ? args[gpuIdx + 1] : "T4";

      if (opts.failCards?.includes(card)) {
        return { code: 1, stdout: "", stderr: `HTTP 503 Service Unavailable: ${card} out of capacity` };
      }
      if (opts.failSecondWorkerWith412 && provisionedCount >= 1) {
        return { code: 1, stdout: "", stderr: "HTTP 412 Precondition Failed: too many assignments" };
      }
      provisionedCount += 1;
      activeSessions.set(name, card);
      return { code: 0, stdout: `Allocated ${card}`, stderr: "" };
    }
    if (args[0] === "stop") {
      const sIdx = args.indexOf("-s");
      const target = sIdx >= 0 ? args[sIdx + 1] : args[1];
      activeSessions.delete(target);
      return { code: 0, stdout: `Stopped ${target}`, stderr: "" };
    }
    if (args[0] === "exec") {
      if (opts.failAllExec) {
        return { code: opts.failAllExec.code, stdout: "", stderr: opts.failAllExec.stderr };
      }
      const sIdx = args.indexOf("-s");
      const session = sIdx >= 0 ? args[sIdx + 1] : (args[1] ?? "unknown");
      const payload = decodePayload(execOpts?.stdin);

      // Bootstrap or pull command
      if (!("path" in payload)) {
        return {
          code: 0,
          stdout: extractSentinelAndRespond(execOpts?.stdin, { ok: true, ollamaReady: true }),
          stderr: "",
        };
      }

      if (payload.path === "/api/generate") {
        execSessions.push(session);
        if (opts.execErrorStatus) {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(execOpts?.stdin, {
              status: opts.execErrorStatus,
              body: { error: opts.execErrorBody ?? "error" },
            }),
            stderr: "",
          };
        }
        const body = payload.body as { model: string; prompt: string };
        return {
          code: 0,
          stdout: extractSentinelAndRespond(execOpts?.stdin, {
            status: 200,
            body: {
              model: body.model,
              response: `ok:${session}:${body.prompt}`,
              done: true,
              prompt_eval_count: 10,
              eval_count: 4,
              total_duration: 1_000_000,
            },
          }),
          stderr: "",
        };
      }

      if (payload.path === "/api/chat") {
        execSessions.push(session);
        if (opts.execErrorStatus) {
          return {
            code: 0,
            stdout: extractSentinelAndRespond(execOpts?.stdin, {
              status: opts.execErrorStatus,
              body: { error: opts.execErrorBody ?? "error" },
            }),
            stderr: "",
          };
        }
        const body = payload.body as { model: string; think?: boolean; messages: Array<{ content: string }> };
        return {
          code: 0,
          stdout: extractSentinelAndRespond(execOpts?.stdin, {
            status: 200,
            body: {
              model: body.model,
              message: {
                role: "assistant",
                content: `chat:${session}:think=${String(body.think)}`,
                ...(body.think === true ? { thinking: "step-by-step" } : {}),
              },
              prompt_eval_count: 12,
              eval_count: 5,
            },
          }),
          stderr: "",
        };
      }

      if (payload.path === "/api/embed") {
        execSessions.push(session);
        const body = payload.body as { model: string };
        return {
          code: 0,
          stdout: extractSentinelAndRespond(execOpts?.stdin, {
            status: 200,
            body: { model: body.model, embeddings: [[0.25, 0.75]] },
          }),
          stderr: "",
        };
      }

      if (payload.path === "/api/ps") {
        return {
          code: 0,
          stdout: extractSentinelAndRespond(execOpts?.stdin, {
            status: 200,
            body: {
              models: opts.psModels ?? [
                {
                  name: "qwen3:8b",
                  size: 5_000_000_000,
                  size_vram: 5_000_000_000,
                  expires_at: "2026-12-11T14:00:00Z",
                },
              ],
            },
          }),
          stderr: "",
        };
      }

      if (payload.path === "/api/tags") {
        return {
          code: 0,
          stdout: extractSentinelAndRespond(execOpts?.stdin, {
            status: 200,
            body: {
              models: opts.tagModels ?? [{ name: "qwen3:8b" }, { name: "nomic-embed-text" }],
            },
          }),
          stderr: "",
        };
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  return { executor, calls, execSessions, activeSessions };
}

describe("Colab Compute provider config & profile selection", () => {
  it("returns null when INTERN_PROVIDER is unset or local", () => {
    expect(isColabProviderEnabled({})).toBe(false);
    expect(loadColabConfig({})).toBeNull();
    expect(loadColabConfig({ INTERN_PROVIDER: "local" })).toBeNull();
    expect(loadColabConfig({ INTERN_PROVIDER: "ollama" })).toBeNull();
  });

  it("enables T4-first defaults with INTERN_PROVIDER=colab or INTERN_COLAB_ENABLED=1", () => {
    const cfg = loadColabConfig({ INTERN_PROVIDER: "colab" });
    expect(cfg).not.toBeNull();
    expect(cfg!.cardChain).toEqual(["T4"]);
    expect(cfg!.shape).toBe("standard");
    expect(cfg!.session).toBe("ollama-intern");
    expect(cfg!.workers).toBe(1);
    expect(cfg!.autoStart).toBe(true);
    expect(cfg!.stopOnExit).toBe(true);
    expect(cfg!.minBalanceCu).toBe(1.0);
    expect(cfg!.keepAlive).toBe("15m");

    expect(isColabProviderEnabled({ INTERN_COLAB_ENABLED: "1" })).toBe(true);
  });

  it("parses fallback chains, 2x T4 workers, pool ceiling clamping, and budget knobs", () => {
    const cfg = loadColabConfig({
      INTERN_PROVIDER: "colab",
      INTERN_COLAB_GPU: "auto",
      INTERN_COLAB_SHAPE: "high-mem",
      INTERN_COLAB_SESSION: "intern-team",
      INTERN_COLAB_WORKERS: "4", // clamped to T4 poolCeiling (2)
      INTERN_COLAB_MIN_BALANCE: "5",
      INTERN_COLAB_MAX_RATE: "2.5",
      INTERN_COLAB_CAP_CU: "8.0",
      INTERN_COLAB_WALL_MS: "1800000",
      INTERN_COLAB_AUTO_START: "false",
      INTERN_COLAB_STOP_ON_EXIT: "0",
      INTERN_COLAB_KEEP_ALIVE: "30m",
      INTERN_COLAB_BIN: "/usr/local/bin/colab",
    });
    expect(cfg).toEqual({
      cardChain: ["T4", "L4"],
      shape: "high-mem",
      session: "intern-team",
      workers: 2,
      autoStart: false,
      stopOnExit: false,
      minBalanceCu: 5,
      maxRateCuPerHr: 2.5,
      capCu: 8,
      wallMs: 1_800_000,
      keepAlive: "30m",
      colabBin: "/usr/local/bin/colab",
    });

    // V5E1 TPU pool ceiling is 1 -> clamps workers=2 down to 1.
    const tpu = loadColabConfig({
      INTERN_PROVIDER: "colab",
      INTERN_COLAB_GPU: "V5E1",
      INTERN_COLAB_WORKERS: "2",
    });
    expect(tpu!.workers).toBe(1);
  });

  it("rejects invalid provider, GPU card, shape, session, booleans, and numbers fail-fast", () => {
    const badEnvs: NodeJS.ProcessEnv[] = [
      { INTERN_PROVIDER: "bogus" },
      { INTERN_PROVIDER: "colab", INTERN_COLAB_GPU: "RTX9999" },
      { INTERN_PROVIDER: "colab", INTERN_COLAB_SHAPE: "huge" },
      { INTERN_PROVIDER: "colab", INTERN_COLAB_SESSION: "-bad-leading-dash" },
      { INTERN_PROVIDER: "colab", INTERN_COLAB_WORKERS: "0" },
      { INTERN_PROVIDER: "colab", INTERN_COLAB_WORKERS: "1.5" },
      { INTERN_PROVIDER: "colab", INTERN_COLAB_CAP_CU: "0" },
      { INTERN_PROVIDER: "colab", INTERN_COLAB_WALL_MS: "500" },
      { INTERN_PROVIDER: "colab", INTERN_COLAB_AUTO_START: "maybe" },
    ];
    for (const env of badEnvs) {
      let caught: unknown;
      try {
        loadColabConfig(env);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(InternError);
      expect((caught as InternError).code).toBe("CONFIG_INVALID");
    }
  });

  it("auto-selects colab-t4 profile when INTERN_PROVIDER=colab and INTERN_PROFILE is unset", () => {
    const p = loadProfile({ INTERN_PROVIDER: "colab" });
    expect(p.name).toBe("colab-t4");
    expect(p.prewarm).toEqual([]);
    expect(p.tiers).toEqual(PROFILES["colab-t4"].tiers);

    // Explicit INTERN_PROFILE still wins.
    expect(loadProfile({ INTERN_PROVIDER: "colab", INTERN_PROFILE: "m5-max" }).name).toBe("m5-max");

    // detectEnvOverrides compares against colab-t4 baseline when INTERN_PROVIDER=colab.
    const overrides = detectEnvOverrides({
      INTERN_PROVIDER: "colab",
      INTERN_TIER_DEEP: "qwen3:8b",
    });
    expect(overrides).toEqual([
      { key: "INTERN_TIER_DEEP", tier: "deep", from: "qwen3:14b", to: "qwen3:8b" },
    ]);
  });
});

describe("ColabInternClient (zero-spend fake executor)", () => {
  it("probe(), residency(), and listModels() never provision a Colab VM before first inference", async () => {
    const fake = makeFakeColabExecutor({ balanceCu: 150 });
    const cfg = loadColabConfig({ INTERN_PROVIDER: "colab" })!;
    const client = new ColabInternClient(cfg, { executor: fake.executor });

    const probe = await client.probe();
    expect(probe).toEqual({ ok: true });
    expect(await client.residency("qwen3:8b")).toBeNull();
    expect(await client.listModels()).toEqual([]);
    expect(fake.calls.some((c) => c[0] === "new")).toBe(false);
  });

  it("probe() reports low balance and unreachable CLI cleanly without secrets", async () => {
    const low = makeFakeColabExecutor({ balanceCu: 0.25 });
    const cfg = loadColabConfig({ INTERN_PROVIDER: "colab", INTERN_COLAB_MIN_BALANCE: "2.0" })!;
    const lowClient = new ColabInternClient(cfg, { executor: low.executor });
    const lowProbe = await lowClient.probe();
    expect(lowProbe.ok).toBe(false);
    expect(lowProbe.reason).toContain("below INTERN_COLAB_MIN_BALANCE");

    const broken = makeFakeColabExecutor({
      failUsageWith: "401 Unauthorized colab-runtime-proxy-token=eyJhbGciOiJIUzI1NiJ9.payload.sig",
    });
    const brokenClient = new ColabInternClient(cfg, { executor: broken.executor });
    const brokenProbe = await brokenClient.probe();
    expect(brokenProbe.ok).toBe(false);
    expect(brokenProbe.reason).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  it("falls back L4 -> T4 on HTTP 503, runs generate/think/chat/embed/residency/listModels, and stops on close()", async () => {
    const fake = makeFakeColabExecutor({ failCards: ["L4"] });
    const cfg = loadColabConfig({
      INTERN_PROVIDER: "colab",
      INTERN_COLAB_GPU: "L4,T4",
      INTERN_COLAB_SESSION: "intern-fallback",
    })!;
    const client = new ColabInternClient(cfg, { executor: fake.executor });

    const gen = await client.generate({ model: "qwen3:8b", prompt: "ping" });
    expect(gen.response).toBe("ok:intern-fallback:ping");
    expect(gen.done).toBe(true);
    expect(gen.prompt_eval_count).toBe(10);
    expect(gen.eval_count).toBe(4);

    // generate() with think=false routes through /api/chat so Qwen 3 CoT toggle works.
    const noThink = await client.generate({
      model: "qwen3:8b",
      system: "be brief",
      prompt: "classify",
      think: false,
    });
    expect(noThink.response).toBe("chat:intern-fallback:think=false");
    expect(noThink.thinking).toBeUndefined();

    const withThink = await client.generate({
      model: "qwen3:14b",
      prompt: "reason",
      think: true,
    });
    expect(withThink.thinking).toBe("step-by-step");

    const chat = await client.chat({
      model: "qwen3:8b",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(chat.message.role).toBe("assistant");
    expect(chat.message.content).toContain("chat:intern-fallback");

    const emb = await client.embed({ model: "nomic-embed-text", input: "hello" });
    expect(emb.embeddings).toEqual([[0.25, 0.75]]);

    const resLoaded = await client.residency("qwen3:8b");
    expect(resLoaded).toEqual({
      in_vram: true,
      size_bytes: 5_000_000_000,
      size_vram_bytes: 5_000_000_000,
      evicted: false,
      expires_at: "2026-12-11T14:00:00Z",
    });
    const resMissing = await client.residency("other:7b");
    expect(resMissing?.in_vram).toBe(false);
    expect(resMissing?.evicted).toBe(true);

    expect(await client.listModels()).toEqual(["qwen3:8b", "nomic-embed-text"]);

    const status = client.status();
    expect(status.activeWorkers).toBe(1);
    expect(status.activeSessions[0]).toEqual({
      session: "intern-fallback",
      card: "T4",
      shape: "standard",
    });

    await client.close();
    expect(fake.activeSessions.size).toBe(0);
    await expect(client.generate({ model: "qwen3:8b", prompt: "after" })).rejects.toThrow(
      /closed/i,
    );
  });

  it("shards concurrent calls across 2x T4 workers round-robin and stops both on close()", async () => {
    const fake = makeFakeColabExecutor();
    const cfg = loadColabConfig({
      INTERN_PROVIDER: "colab",
      INTERN_COLAB_GPU: "T4",
      INTERN_COLAB_WORKERS: "2",
      INTERN_COLAB_SESSION: "intern-pool",
    })!;
    const client = new ColabInternClient(cfg, { executor: fake.executor });

    const [r1, r2, r3, r4] = await Promise.all([
      client.generate({ model: "qwen3:8b", prompt: "a" }),
      client.generate({ model: "qwen3:8b", prompt: "b" }),
      client.generate({ model: "qwen3:8b", prompt: "c" }),
      client.generate({ model: "qwen3:8b", prompt: "d" }),
    ]);

    const sessions = [r1.response, r2.response, r3.response, r4.response].map((s) => s.split(":")[1]);
    expect(sessions.filter((s) => s === "intern-pool-w1").length).toBe(2);
    expect(sessions.filter((s) => s === "intern-pool-w2").length).toBe(2);
    expect(client.status().activeWorkers).toBe(2);

    await client.close();
    expect(fake.activeSessions.size).toBe(0);
  });

  it("auto-degrades from 2x T4 to 1x T4 cleanly on HTTP 412 pool ceiling", async () => {
    const warnings: string[] = [];
    const fake = makeFakeColabExecutor({ failSecondWorkerWith412: true });
    const cfg = loadColabConfig({
      INTERN_PROVIDER: "colab",
      INTERN_COLAB_WORKERS: "2",
      INTERN_COLAB_SESSION: "intern-412",
    })!;
    const client = new ColabInternClient(cfg, {
      executor: fake.executor,
      warn: (line) => warnings.push(line),
    });

    const r1 = await client.generate({ model: "qwen3:8b", prompt: "x" });
    const r2 = await client.generate({ model: "qwen3:8b", prompt: "y" });
    expect(r1.response).toBe("ok:intern-412-w1:x");
    expect(r2.response).toBe("ok:intern-412-w1:y");
    expect(client.status().activeWorkers).toBe(1);
    expect(warnings.some((w) => w.includes("POOL_CEILING_REACHED"))).toBe(true);

    await client.close();
  });

  it("maps Colab model-missing and auth errors to InternError codes cleanly", async () => {
    const modelErr = makeFakeColabExecutor({
      execErrorStatus: 404,
      execErrorBody: "model 'missing:1b' not found",
    });
    const cfg = loadColabConfig({ INTERN_PROVIDER: "colab" })!;
    const c1 = new ColabInternClient(cfg, { executor: modelErr.executor });
    await expect(c1.generate({ model: "missing:1b", prompt: "hi" })).rejects.toMatchObject({
      code: "OLLAMA_MODEL_MISSING",
    });
    await c1.close();

    const authErr = makeFakeColabExecutor({
      failUsageWith: "401 Unauthorized: run colab login",
    });
    const c2 = new ColabInternClient(cfg, { executor: authErr.executor });
    await expect(c2.generate({ model: "qwen3:8b", prompt: "hi" })).rejects.toMatchObject({
      code: "OLLAMA_AUTH_FAILED",
    });
  });
});
