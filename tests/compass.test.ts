import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  __cliInternals,
  buildInternCompassClientConfig,
  buildInternCompassConfig,
  COMPASS_CLIENTS,
  COMPASS_EMBEDDERS,
  COMPASS_HELP_TEXT,
  COMPASS_MODES,
  COMPASS_RUNNERS,
  CompassOptionError,
  INTERN_COMPASS_BACKEND,
  INTERN_COMPASS_KEYWORDS,
  INTERN_PROFILES,
  INTERN_PROVIDERS,
  runCompassCliArgs,
  STUDIO_SERVER_IDS,
} from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const BIN_PATH = resolve(REPO_ROOT, "dist", "index.js");
const COMPASS_SRC_PATH = resolve(REPO_ROOT, "src", "compass.ts");

describe("ollama-intern-mcp Tool Compass (v2.6+) integration", () => {
  it("keeps src/compass.ts pure in-memory with zero disk/network/subprocess side effects", () => {
    const src = readFileSync(COMPASS_SRC_PATH, "utf8");
    expect(src).not.toMatch(/node:fs|['"]fs['"]|writeFile|child_process|node:http|node:https|fetch\(/);
  });

  it("builds dev-bench, solo, creative-worlds, and full-studio gateway manifests matching tool-compass v2.6.0", () => {
    expect(COMPASS_MODES).toEqual(["dev-bench", "solo", "creative-worlds", "full-studio"]);
    expect(COMPASS_EMBEDDERS).toEqual(["ollama", "npu", "openai-compatible", "hash"]);
    expect(INTERN_PROFILES).toContain("colab-t4");
    expect(INTERN_PROVIDERS).toEqual(["local", "colab"]);
    expect(INTERN_COMPASS_BACKEND.args).toEqual(["-y", "ollama-intern-mcp"]);

    const devBench = buildInternCompassConfig({
      profile: "dev-rtx5080-qwen3",
      provider: "local",
    });
    expect(devBench.embedding_provider).toBe("ollama");
    expect(devBench.ollama_url).toBe("http://localhost:11434");
    expect(devBench.embedding_model).toBe("nomic-embed-text");
    expect(devBench.hybrid_search).toBe(true);
    expect(devBench.progressive_disclosure).toBe(true);
    expect(devBench.compass_inline_schemas_top_n).toBe(2);
    expect(devBench.auto_sync).toBe(true);
    expect(Object.keys(devBench.backends)).toEqual(["intern", "knowledge", "polyglot"]);
    expect(devBench.backends.intern.args).toEqual(["-y", "ollama-intern-mcp"]);
    expect(devBench.backends.intern.env).toEqual({
      INTERN_PROFILE: "dev-rtx5080-qwen3",
      INTERN_PROVIDER: "local",
    });
    expect(devBench.backends.intern.keywords).toEqual([...INTERN_COMPASS_KEYWORDS]);
    expect(devBench.backends.knowledge.args).toEqual([
      "-y",
      "-p",
      "@mcptoolshop/repo-knowledge",
      "rk",
      "mcp",
    ]);
    expect(devBench.backends.polyglot.args).toEqual(["-y", "@mcptoolshop/polyglot-mcp"]);

    const soloColab = buildInternCompassConfig({
      mode: "solo",
      provider: "colab",
      profile: "colab-t4",
      colabGpu: "T4",
      local: true,
      localServerPath: "/repo/dist/index.js",
      inlineSchemasTopN: 4,
    });
    expect(Object.keys(soloColab.backends)).toEqual(["intern"]);
    expect(soloColab.backends.intern.command).toBe("node");
    expect(soloColab.backends.intern.args).toEqual(["/repo/dist/index.js"]);
    expect(soloColab.backends.intern.env).toEqual({
      INTERN_PROFILE: "colab-t4",
      INTERN_PROVIDER: "colab",
      INTERN_COLAB_GPU: "T4",
    });
    expect(soloColab.compass_inline_schemas_top_n).toBe(4);

    const defaultLocal = buildInternCompassConfig({ mode: "solo", local: true });
    expect(defaultLocal.backends.intern.args[0]).toMatch(/dist[\\/]index\.js$/);

    const creative = buildInternCompassConfig({ mode: "creative-worlds" });
    expect(Object.keys(creative.backends)).toEqual([
      "intern",
      "storyboard",
      "world",
      "voice",
      "humor",
    ]);
    expect(creative.backends.world.args).toEqual(["-y", "@world-forge/mcp"]);
    expect(creative.backends.storyboard.args).toEqual(["-y", "@storyboard-os/mcp"]);

    const full = buildInternCompassConfig({ mode: "full-studio" });
    expect(Object.keys(full.backends)).toEqual([...STUDIO_SERVER_IDS]);
    expect(full.backends.jam.args).toEqual([
      "-y",
      "-p",
      "@mcptoolshop/ai-jam-sessions",
      "ai-jam-sessions-mcp",
    ]);

    const subset = buildInternCompassConfig({ servers: ["intern", "knowledge", "intern"] });
    expect(Object.keys(subset.backends)).toEqual(["intern", "knowledge"]);
  });

  it("supports npu, openai-compatible, and hash embedders and rejects invalid options", () => {
    const npu = buildInternCompassConfig({ embedder: "npu" });
    expect(npu.embedding_provider).toBe("ollama");
    expect(npu.ollama_url).toBe("http://127.0.0.1:11491");
    expect(npu.embedding_model).toBe("bge-base-en-v1.5");
    expect(npu.embedding_query_prefix).toBe("");
    expect(npu.embedding_document_prefix).toBe("");

    const openai = buildInternCompassConfig({
      embedder: "openai-compatible",
      embedUrl: "http://127.0.0.1:9999",
      embedModel: "custom-embed",
    });
    expect(openai.embedding_provider).toBe("openai-compatible");
    expect(openai.embedding_base_url).toBe("http://127.0.0.1:9999");
    expect(openai.embedding_model).toBe("custom-embed");

    const openaiDefaults = buildInternCompassConfig({ embedder: "openai-compatible" });
    expect(openaiDefaults.embedding_base_url).toBe("http://127.0.0.1:1234");

    const hash = buildInternCompassConfig({ embedder: "hash", inlineSchemasTopN: 0 });
    expect(hash.embedding_provider).toBe("hash");
    expect(hash.compass_inline_schemas_top_n).toBe(0);

    expect(() => buildInternCompassConfig({ mode: "bad" as never })).toThrow(CompassOptionError);
    expect(() => buildInternCompassConfig({ embedder: "bad" as never })).toThrow(CompassOptionError);
    expect(() => buildInternCompassConfig({ profile: "bad" as never })).toThrow(/Unknown --profile/);
    expect(() => buildInternCompassConfig({ provider: "bad" as never })).toThrow(/Unknown --provider/);
    expect(() => buildInternCompassConfig({ inlineSchemasTopN: -1 })).toThrow(/--inline-schemas/);
    expect(() => buildInternCompassConfig({ inlineSchemasTopN: 11 })).toThrow(/--inline-schemas/);
    expect(() => buildInternCompassConfig({ inlineSchemasTopN: 1.5 })).toThrow(/--inline-schemas/);
    expect(() => buildInternCompassConfig({ servers: ["", " "] })).toThrow(/at least one server ID/);
    expect(() => buildInternCompassConfig({ servers: ["intern", "bogus"] })).toThrow(/Unknown studio server/);
  });

  it("builds MCP client manifests across claude, antigravity, cursor, and vscode across all 4 runners", () => {
    for (const client of COMPASS_CLIENTS) {
      for (const runner of COMPASS_RUNNERS) {
        const snippet = buildInternCompassClientConfig({
          client,
          runner,
          configPath: "/workspace/compass_config.json",
          serverName: "intern-compass",
        });
        const root =
          client === "vscode"
            ? ((snippet.mcp as Record<string, unknown>).servers as Record<string, Record<string, unknown>>)
            : (snippet.mcpServers as Record<string, Record<string, unknown>>);
        const entry = root["intern-compass"];
        expect(entry).toBeDefined();
        if (runner === "docker") {
          expect(entry.command).toBe("docker");
          expect(entry.args).toContain("ghcr.io/mcp-tool-shop-org/tool-compass:gateway");
        } else {
          expect(entry.args).toContain("serve");
          expect(entry.env).toEqual({ TOOL_COMPASS_CONFIG: "/workspace/compass_config.json" });
        }
      }
    }

    const defaults = buildInternCompassClientConfig();
    expect((defaults.mcpServers as Record<string, unknown>)["tool-compass"]).toBeDefined();

    expect(() => buildInternCompassClientConfig({ client: "vim" as never })).toThrow(/Unknown --client/);
    expect(() => buildInternCompassClientConfig({ runner: "bunx" as never })).toThrow(/Unknown --runner/);
  });

  it("parses and runs `ollama-intern-mcp compass` CLI flags in-process and via compiled binary", () => {
    expect(runCompassCliArgs(["--help"])).toEqual({
      action: "help",
      message: COMPASS_HELP_TEXT,
      exitCode: 0,
    });
    expect(runCompassCliArgs(["-h"]).action).toBe("help");

    const soloNpu = runCompassCliArgs([
      "--mode",
      "solo",
      "--embedder",
      "npu",
      "--embed-url",
      "http://127.0.0.1:11491",
      "--embed-model",
      "bge-base-en-v1.5",
      "--inline-schemas",
      "3",
      "--profile",
      "m5-max",
      "--provider",
      "colab",
      "--colab-gpu",
      "L4,T4",
      "--local-server-path",
      "/tmp/index.js",
    ]);
    expect(soloNpu.action).toBe("compass");
    expect(soloNpu.exitCode).toBe(0);
    const parsedNpu = JSON.parse(soloNpu.message) as {
      embedding_provider: string;
      ollama_url: string;
      compass_inline_schemas_top_n: number;
      backends: { intern: { command: string; args: string[]; env: Record<string, string> } };
    };
    expect(parsedNpu.embedding_provider).toBe("ollama");
    expect(parsedNpu.ollama_url).toBe("http://127.0.0.1:11491");
    expect(parsedNpu.compass_inline_schemas_top_n).toBe(3);
    expect(parsedNpu.backends.intern.command).toBe("node");
    expect(parsedNpu.backends.intern.args).toEqual(["/tmp/index.js"]);
    expect(parsedNpu.backends.intern.env).toEqual({
      INTERN_PROFILE: "m5-max",
      INTERN_PROVIDER: "colab",
      INTERN_COLAB_GPU: "L4,T4",
    });

    const vscodeDocker = runCompassCliArgs([
      "--servers",
      "intern,knowledge",
      "--local",
      "--client",
      "vscode",
      "--runner",
      "docker",
      "--config-path",
      "./my-compass.json",
      "--server-name",
      "bench-gateway",
    ]);
    expect(vscodeDocker.action).toBe("compass");
    expect(vscodeDocker.exitCode).toBe(0);
    const parsedClient = JSON.parse(vscodeDocker.message) as {
      mcp: { servers: Record<string, { command: string }> };
    };
    expect(parsedClient.mcp.servers["bench-gateway"].command).toBe("docker");

    for (const badArgs of [
      ["--unknown-flag"],
      ["--mode"],
      ["--mode", "--local"],
      ["--inline-schemas", "abc"],
      ["--client", "invalid-ide"],
    ]) {
      const errRes = runCompassCliArgs(badArgs);
      expect(errRes.action).toBe("error");
      expect(errRes.exitCode).toBe(1);
      expect(errRes.message).toContain("ollama-intern:");
    }

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(__cliInternals.runCliCompass(["--mode", "solo", "--embedder", "hash"])).toBe(0);
      expect(JSON.parse(String(logSpy.mock.calls[0]?.[0] ?? "{}")).embedding_provider).toBe("hash");

      expect(__cliInternals.runCliCompass(["--bad-flag"])).toBe(1);
      expect(String(errSpy.mock.calls[0]?.[0] ?? "")).toContain("ollama-intern:");
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }

    const binStdout = execFileSync(
      process.execPath,
      [BIN_PATH, "compass", "--mode", "dev-bench", "--embedder", "npu"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 15_000 },
    );
    const binConfig = JSON.parse(binStdout) as {
      ollama_url: string;
      backends: Record<string, { args: string[] }>;
    };
    expect(binConfig.ollama_url).toBe("http://127.0.0.1:11491");
    expect(Object.keys(binConfig.backends)).toEqual(["intern", "knowledge", "polyglot"]);
  });
});
