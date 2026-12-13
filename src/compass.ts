/**
 * Tool Compass (v2.6+) progressive semantic MCP gateway & client snippet builders
 * for `ollama-intern-mcp`.
 *
 * Why this exists:
 *   - `ollama-intern-mcp` exposes 44 job-shaped MCP tools; when paired with
 *     `repo-knowledge` (30 tools), `polyglot-mcp`, or creative studio servers,
 *     loading every schema upfront costs tens of thousands of prompt tokens.
 *   - Routing through `@mcptoolshop/tool-compass` (`v2.6.0+`) collapses all
 *     configured backends into 13 gateway tools with 2-hop schema inlining and
 *     optional Intel AI Boost NPU embeddings (`--embedder npu` on `127.0.0.1:11491`),
 *     leaving GPU VRAM completely dedicated to `hermes3:8b` / `qwen3`.
 *
 * Pure in-memory module:
 *   - Zero network egress, zero filesystem writes, zero added MCP tools
 *     (the 44-tool MCP surface remains unchanged).
 *   - Exact wire parity with `tool-compass` v2.6.0 (`CompassConfig.from_dict`,
 *     `embedding_provider`, `default_timeout`, `TOOL_COMPASS_CONFIG`, and
 *     `tool-compass serve`).
 */

import { resolve as resolvePath } from "node:path";

export const COMPASS_MODES = [
  "dev-bench",
  "solo",
  "creative-worlds",
  "full-studio",
] as const;
export type CompassMode = (typeof COMPASS_MODES)[number];

export const COMPASS_EMBEDDERS = [
  "ollama",
  "npu",
  "openai-compatible",
  "hash",
] as const;
export type CompassEmbedder = (typeof COMPASS_EMBEDDERS)[number];

export const COMPASS_CLIENTS = [
  "claude",
  "antigravity",
  "cursor",
  "vscode",
] as const;
export type CompassClient = (typeof COMPASS_CLIENTS)[number];

export const COMPASS_RUNNERS = ["npx", "uvx", "python", "docker"] as const;
export type CompassRunner = (typeof COMPASS_RUNNERS)[number];

export const INTERN_PROFILES = [
  "dev-rtx5080",
  "dev-rtx5080-qwen3",
  "m5-max",
  "colab-t4",
] as const;
export type InternCompassProfile = (typeof INTERN_PROFILES)[number];

export const INTERN_PROVIDERS = ["local", "colab"] as const;
export type InternCompassProvider = (typeof INTERN_PROVIDERS)[number];

export const STUDIO_SERVER_IDS = [
  "intern",
  "knowledge",
  "polyglot",
  "storyboard",
  "world",
  "voice",
  "humor",
  "jam",
] as const;
export type StudioServerId = (typeof STUDIO_SERVER_IDS)[number];

/**
 * Curated intent and domain keywords covering all 44 `ollama-intern-mcp` tools
 * (atoms, briefs, packs, corpus RAG, artifacts, refactor/review/verification,
 * log economics, and Colab/local profiles).
 */
export const INTERN_COMPASS_KEYWORDS: readonly string[] = Object.freeze([
  "ollama",
  "intern",
  "local-llm",
  "hermes",
  "qwen3",
  "colab",
  "delegate",
  "bulk-analysis",
  "summarize",
  "classify",
  "extract",
  "draft",
  "research",
  "triage-logs",
  "logs",
  "incident",
  "incident-pack",
  "incident-brief",
  "change-pack",
  "change-brief",
  "repo-pack",
  "repo-brief",
  "corpus",
  "rag",
  "embed",
  "rerank",
  "code-review",
  "code-map",
  "code-citation",
  "refactor-plan",
  "multi-file-refactor",
  "hypothesis-drill",
  "verify-claims",
  "batch-proof",
  "artifacts",
  "doctor",
]);

export interface CompassStdioBackend {
  readonly type: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly default_timeout: number;
  readonly description: string;
  readonly category: string;
  readonly keywords: readonly string[];
}

export interface CompassGatewayConfig {
  readonly embedding_provider: "ollama" | "openai-compatible" | "hash";
  readonly ollama_url?: string;
  readonly embedding_base_url?: string;
  readonly embedding_model?: string;
  readonly embedding_query_prefix?: string;
  readonly embedding_document_prefix?: string;
  readonly default_top_k: number;
  readonly min_confidence: number;
  readonly hybrid_search: boolean;
  readonly progressive_disclosure: boolean;
  readonly compass_inline_schemas_top_n: number;
  readonly auto_sync: boolean;
  readonly backends: Readonly<Record<string, CompassStdioBackend>>;
}

export interface BuildInternCompassConfigOptions {
  /** `dev-bench` (intern + knowledge + polyglot), `solo` (intern only), `creative-worlds` (intern + storyboard + world + voice + humor), or `full-studio` (all 8). Default: `dev-bench`. */
  readonly mode?: CompassMode;
  /** Optional explicit server subset (`intern`, `knowledge`, `polyglot`, `storyboard`, `world`, `voice`, `humor`, `jam`). Overrides `mode` when provided. */
  readonly servers?: readonly string[];
  /** Embedding backend (`ollama`, `npu` on `127.0.0.1:11491`, `openai-compatible`, or `hash`). Default: `ollama`. */
  readonly embedder?: CompassEmbedder;
  /** Optional custom embedding endpoint URL. */
  readonly embedUrl?: string;
  /** Optional custom embedding model identifier. */
  readonly embedModel?: string;
  /** Top-N `compass()` matches that inline full JSON schemas automatically (`0..10`). Default: `2`. */
  readonly inlineSchemasTopN?: number;
  /** Optional `INTERN_PROFILE` injected into `backends.intern.env`. */
  readonly profile?: InternCompassProfile;
  /** Optional `INTERN_PROVIDER` (`local` | `colab`) injected into `backends.intern.env`. */
  readonly provider?: InternCompassProvider;
  /** Optional `INTERN_COLAB_GPU` spec injected into `backends.intern.env`. */
  readonly colabGpu?: string;
  /** Point `intern` backend at a local `dist/index.js` build instead of `npx -y ollama-intern-mcp`. Default: `false`. */
  readonly local?: boolean;
  /** Explicit path to local `dist/index.js` when `local: true`. */
  readonly localServerPath?: string;
}

export interface BuildInternCompassClientOptions {
  /** Target MCP client (`claude`, `antigravity`, `cursor`, or `vscode`). Default: `claude`. */
  readonly client?: CompassClient;
  /** Gateway launcher (`npx`, `uvx`, `python`, or `docker`). Default: `npx`. */
  readonly runner?: CompassRunner;
  /** Path to `compass_config.json` injected via `TOOL_COMPASS_CONFIG`. Default: `./compass_config.json`. */
  readonly configPath?: string;
  /** Server key registered in the client manifest. Default: `tool-compass`. */
  readonly serverName?: string;
}

export class CompassOptionError extends Error {
  readonly exitCode = 1;

  constructor(message: string) {
    super(message);
    this.name = "CompassOptionError";
  }
}

export const INTERN_COMPASS_BACKEND: CompassStdioBackend = Object.freeze({
  type: "stdio",
  command: "npx",
  args: Object.freeze(["-y", "ollama-intern-mcp"]),
  env: Object.freeze({}),
  default_timeout: 120.0,
  category: "analysis",
  description:
    "Ollama Intern (44 job-shaped local-LLM tools across instant/workhorse/deep/embed tiers + optional Colab Compute Units): log triage, incident/change/repo briefs & durable packs, hybrid lexical+vector corpus RAG, code review & citations, multi-file refactor plans, cross-family claim verification, batch proof checks, and NDJSON economics.",
  keywords: INTERN_COMPASS_KEYWORDS,
});

function buildBackendCatalog(opts: {
  local: boolean;
  localServerPath?: string;
  profile?: InternCompassProfile;
  provider?: InternCompassProvider;
  colabGpu?: string;
}): Record<StudioServerId, CompassStdioBackend> {
  const internEnv: Record<string, string> = {};
  if (opts.profile) internEnv.INTERN_PROFILE = opts.profile;
  if (opts.provider) internEnv.INTERN_PROVIDER = opts.provider;
  if (opts.colabGpu && opts.colabGpu.trim().length > 0) {
    internEnv.INTERN_COLAB_GPU = opts.colabGpu.trim();
  }

  const internCommand = opts.local ? "node" : INTERN_COMPASS_BACKEND.command;
  const internArgs = opts.local
    ? [opts.localServerPath ?? resolvePath("dist", "index.js")]
    : [...INTERN_COMPASS_BACKEND.args];

  return {
    intern: {
      ...INTERN_COMPASS_BACKEND,
      command: internCommand,
      args: internArgs,
      env: internEnv,
      keywords: [...INTERN_COMPASS_KEYWORDS],
    },
    knowledge: {
      type: "stdio",
      command: "npx",
      args: ["-y", "-p", "@mcptoolshop/repo-knowledge", "rk", "mcp"],
      env: {},
      default_timeout: 30.0,
      category: "search",
      description:
        "Repo Knowledge (30 tools): SQLite + FTS5 relational repository knowledge base, thesis & architecture notes, 80-control security/quality audit evidence, and dogfood intelligence.",
      keywords: [
        "repo",
        "knowledge",
        "fts5",
        "audit",
        "architecture",
        "posture",
        "findings",
        "dogfood",
        "inventory",
      ],
    },
    polyglot: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@mcptoolshop/polyglot-mcp"],
      env: {},
      default_timeout: 180.0,
      category: "translation",
      description:
        "Polyglot MCP: local TranslateGemma multi-language README and Markdown translation with segment-level caching and span pinning.",
      keywords: [
        "translate",
        "translation",
        "readme",
        "i18n",
        "polyglot",
        "languages",
        "markdown",
        "translategemma",
      ],
    },
    storyboard: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@storyboard-os/mcp"],
      env: {},
      default_timeout: 30.0,
      category: "creative",
      description:
        "Storyboard OS (9 C3-safe tools across RPG, Marketing, Cinematic, and Screenplay verticals): inspect, validate, signals, structural diff, 12 Gold templates, C4 Handoff export, Post-C4 compilers, and contrastive patch proposals.",
      keywords: [
        "storyboard",
        "narrative",
        "quest",
        "screenplay",
        "cinematic",
        "marketing",
        "fountain",
        "fdx",
        "handoff",
        "patch",
      ],
    },
    world: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@world-forge/mcp"],
      env: {},
      default_timeout: 30.0,
      category: "creative",
      description:
        "World Forge (7 pure in-memory tools): 2D/2.5D RPG world scaffolding, 89-rule schema validation, export readiness inspection, Unreal pack migration/diffing, and deterministic AI RPG Engine, Godot 4, and UE5 compilation.",
      keywords: [
        "world",
        "world-forge",
        "worldbuilding",
        "rpg",
        "dungeon",
        "godot",
        "unreal",
        "ai-rpg-engine",
        "map",
        "spawn",
      ],
    },
    voice: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@mcptoolshop/voice-soundboard-mcp"],
      env: {},
      default_timeout: 30.0,
      category: "voice",
      description:
        "Voice Soundboard: low-latency neural TTS table-reads, dialogue synthesis, expressive presets, and -18 LUFS loudness-normalized voice playback.",
      keywords: [
        "tts",
        "voice",
        "speech",
        "speak",
        "dialogue",
        "soundboard",
        "prosody",
        "narrate",
      ],
    },
    humor: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@mcptoolshop/sensor-humor"],
      env: {},
      default_timeout: 30.0,
      category: "creative",
      description:
        "Sensor Humor: character-first writers-room sidekick reactions, punch-up lines, mood direction, and utterance-adaptive voice prosody cues.",
      keywords: [
        "humor",
        "comedy",
        "joke",
        "roast",
        "sidekick",
        "improv",
        "banter",
        "writers-room",
      ],
    },
    jam: {
      type: "stdio",
      command: "npx",
      args: ["-y", "-p", "@mcptoolshop/ai-jam-sessions", "ai-jam-sessions-mcp"],
      env: {},
      default_timeout: 60.0,
      category: "music",
      description:
        "AI Jam Sessions (56 tools): piano, guitar & vocal synthesis, 109 annotated MIDI songs, SVG piano rolls, CQT PNG spectrograms, and BS.1770-4 LUFS audio QA.",
      keywords: [
        "music",
        "piano",
        "guitar",
        "midi",
        "soundtrack",
        "cue",
        "spectrogram",
        "lufs",
        "singing",
      ],
    },
  };
}

/**
 * Build a `tool-compass` v2.6+ gateway configuration object matching `CompassConfig.from_dict()`.
 */
export function buildInternCompassConfig(
  options: BuildInternCompassConfigOptions = {},
): CompassGatewayConfig {
  const mode = options.mode ?? "dev-bench";
  if (!(COMPASS_MODES as readonly string[]).includes(mode)) {
    throw new CompassOptionError(
      `Unknown compass --mode "${String(mode)}". Supported: ${COMPASS_MODES.join(", ")}.`,
    );
  }

  const embedder = options.embedder ?? "ollama";
  if (!(COMPASS_EMBEDDERS as readonly string[]).includes(embedder)) {
    throw new CompassOptionError(
      `Unknown compass --embedder "${String(embedder)}". Supported: ${COMPASS_EMBEDDERS.join(", ")}.`,
    );
  }

  if (
    options.profile !== undefined &&
    !(INTERN_PROFILES as readonly string[]).includes(options.profile)
  ) {
    throw new CompassOptionError(
      `Unknown --profile "${String(options.profile)}". Supported: ${INTERN_PROFILES.join(", ")}.`,
    );
  }

  if (
    options.provider !== undefined &&
    !(INTERN_PROVIDERS as readonly string[]).includes(options.provider)
  ) {
    throw new CompassOptionError(
      `Unknown --provider "${String(options.provider)}". Supported: ${INTERN_PROVIDERS.join(", ")}.`,
    );
  }

  const inlineSchemasTopN = options.inlineSchemasTopN ?? 2;
  if (
    !Number.isInteger(inlineSchemasTopN) ||
    inlineSchemasTopN < 0 ||
    inlineSchemasTopN > 10
  ) {
    throw new CompassOptionError(
      `Invalid --inline-schemas "${String(inlineSchemasTopN)}". Expected an integer between 0 and 10.`,
    );
  }

  let selectedIds: StudioServerId[];
  if (options.servers !== undefined) {
    const cleaned = options.servers.map((s) => s.trim()).filter(Boolean);
    if (cleaned.length === 0) {
      throw new CompassOptionError(
        `--servers must list at least one server ID. Available: ${STUDIO_SERVER_IDS.join(", ")}.`,
      );
    }
    selectedIds = [];
    for (const raw of cleaned) {
      if (!(STUDIO_SERVER_IDS as readonly string[]).includes(raw)) {
        throw new CompassOptionError(
          `Unknown studio server "${raw}" in --servers. Available: ${STUDIO_SERVER_IDS.join(", ")}.`,
        );
      }
      const typed = raw as StudioServerId;
      if (!selectedIds.includes(typed)) {
        selectedIds.push(typed);
      }
    }
  } else if (mode === "solo") {
    selectedIds = ["intern"];
  } else if (mode === "dev-bench") {
    selectedIds = ["intern", "knowledge", "polyglot"];
  } else if (mode === "creative-worlds") {
    selectedIds = ["intern", "storyboard", "world", "voice", "humor"];
  } else {
    selectedIds = [...STUDIO_SERVER_IDS];
  }

  const catalog = buildBackendCatalog({
    local: Boolean(options.local),
    localServerPath: options.localServerPath,
    profile: options.profile,
    provider: options.provider,
    colabGpu: options.colabGpu,
  });

  const backends: Record<string, CompassStdioBackend> = {};
  for (const id of selectedIds) {
    backends[id] = catalog[id];
  }

  const base = {
    default_top_k: 6,
    min_confidence: 0.25,
    hybrid_search: true,
    progressive_disclosure: true,
    compass_inline_schemas_top_n: inlineSchemasTopN,
    auto_sync: true,
    backends,
  };

  if (embedder === "ollama") {
    return {
      embedding_provider: "ollama",
      ollama_url: options.embedUrl ?? "http://localhost:11434",
      embedding_model: options.embedModel ?? "nomic-embed-text",
      ...base,
    };
  }

  if (embedder === "npu") {
    return {
      embedding_provider: "ollama",
      ollama_url: options.embedUrl ?? "http://127.0.0.1:11491",
      embedding_model: options.embedModel ?? "bge-base-en-v1.5",
      embedding_query_prefix: "",
      embedding_document_prefix: "",
      ...base,
    };
  }

  if (embedder === "openai-compatible") {
    return {
      embedding_provider: "openai-compatible",
      embedding_base_url: options.embedUrl ?? "http://127.0.0.1:1234",
      embedding_model: options.embedModel ?? "text-embedding-3-small",
      ...base,
    };
  }

  return {
    embedding_provider: "hash",
    ...base,
  };
}

/**
 * Build an MCP client configuration snippet (`mcpServers` or VS Code `mcp.servers`)
 * launching `tool-compass serve` with `TOOL_COMPASS_CONFIG`.
 */
export function buildInternCompassClientConfig(
  options: BuildInternCompassClientOptions = {},
): Record<string, unknown> {
  const client = options.client ?? "claude";
  if (!(COMPASS_CLIENTS as readonly string[]).includes(client)) {
    throw new CompassOptionError(
      `Unknown --client "${String(client)}". Supported: ${COMPASS_CLIENTS.join(", ")}.`,
    );
  }

  const runner = options.runner ?? "npx";
  if (!(COMPASS_RUNNERS as readonly string[]).includes(runner)) {
    throw new CompassOptionError(
      `Unknown --runner "${String(runner)}". Supported: ${COMPASS_RUNNERS.join(", ")}.`,
    );
  }

  const configPath =
    options.configPath && options.configPath.trim().length > 0
      ? options.configPath.trim()
      : "./compass_config.json";
  const serverName =
    options.serverName && options.serverName.trim().length > 0
      ? options.serverName.trim()
      : "tool-compass";

  let serverEntry: Record<string, unknown>;
  if (runner === "npx") {
    serverEntry = {
      command: "npx",
      args: ["-y", "@mcptoolshop/tool-compass", "serve"],
      env: { TOOL_COMPASS_CONFIG: configPath },
    };
  } else if (runner === "uvx") {
    serverEntry = {
      command: "uvx",
      args: ["tool-compass", "serve"],
      env: { TOOL_COMPASS_CONFIG: configPath },
    };
  } else if (runner === "python") {
    serverEntry = {
      command: "tool-compass",
      args: ["serve"],
      env: { TOOL_COMPASS_CONFIG: configPath },
    };
  } else {
    serverEntry = {
      command: "docker",
      args: [
        "run",
        "--rm",
        "-i",
        "-v",
        `${configPath}:/app/compass_config.json:ro`,
        "-e",
        "TOOL_COMPASS_CONFIG=/app/compass_config.json",
        "ghcr.io/mcp-tool-shop-org/tool-compass:gateway",
      ],
    };
  }

  const serversBlock = { [serverName]: serverEntry };
  if (client === "vscode") {
    return { mcp: { servers: serversBlock } };
  }
  return { mcpServers: serversBlock };
}

export const COMPASS_HELP_TEXT = `Usage:
  ollama-intern-mcp compass [options]

Emit a Tool Compass (v2.6+) progressive MCP gateway manifest (or MCP client
snippet when --client is set) to stdout (printed, never written).

Options:
  --mode <dev-bench|solo|creative-worlds|full-studio>  Preset bundle (default: dev-bench)
  --servers <id1,id2,...>                              Explicit subset (${STUDIO_SERVER_IDS.join(", ")})
  --embedder <ollama|npu|openai-compatible|hash>       Embedding backend (default: ollama; npu uses 127.0.0.1:11491)
  --embed-url <url>                                    Override embedding endpoint URL
  --embed-model <model>                                Override embedding model name
  --inline-schemas <0..10>                             Top-N matches with inlined schemas (default: 2)
  --profile <dev-rtx5080|dev-rtx5080-qwen3|m5-max|colab-t4>  Set INTERN_PROFILE on intern backend
  --provider <local|colab>                             Set INTERN_PROVIDER on intern backend
  --colab-gpu <spec>                                   Set INTERN_COLAB_GPU on intern backend
  --local                                              Point intern backend at local dist/index.js
  --local-server-path <path>                           Explicit path to local index.js (implies --local)
  --client <claude|antigravity|cursor|vscode>          Emit MCP client snippet instead of gateway config
  --runner <npx|uvx|python|docker>                     Tool Compass launcher for --client (default: npx)
  --config-path <path>                                 TOOL_COMPASS_CONFIG path for --client (default: ./compass_config.json)
  --server-name <name>                                 Server key for --client (default: tool-compass)
  -h, --help                                           Show this help text and exit 0`;

/**
 * Parse `ollama-intern-mcp compass ...` flags and return `{ action, message, exitCode }`
 * without touching disk, network, or `process.exit`.
 */
export function runCompassCliArgs(argv: readonly string[]): {
  action: "compass" | "help" | "error";
  message: string;
  exitCode: number;
} {
  let mode: CompassMode | undefined;
  let servers: string[] | undefined;
  let embedder: CompassEmbedder | undefined;
  let embedUrl: string | undefined;
  let embedModel: string | undefined;
  let inlineSchemasTopN: number | undefined;
  let profile: InternCompassProfile | undefined;
  let provider: InternCompassProvider | undefined;
  let colabGpu: string | undefined;
  let local = false;
  let localServerPath: string | undefined;
  let client: CompassClient | undefined;
  let runner: CompassRunner | undefined;
  let configPath: string | undefined;
  let serverName: string | undefined;

  const takeValue = (flag: string, index: number): string => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("-")) {
      throw new CompassOptionError(`Missing value for ${flag}.`);
    }
    return next;
  };

  try {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      if (!arg) continue;
      if (arg === "--help" || arg === "-h") {
        return { action: "help", message: COMPASS_HELP_TEXT, exitCode: 0 };
      }
      if (arg === "--local") {
        local = true;
      } else if (arg === "--local-server-path") {
        localServerPath = takeValue(arg, i);
        local = true;
        i += 1;
      } else if (arg === "--mode") {
        mode = takeValue(arg, i) as CompassMode;
        i += 1;
      } else if (arg === "--servers") {
        servers = takeValue(arg, i).split(",");
        i += 1;
      } else if (arg === "--embedder") {
        embedder = takeValue(arg, i) as CompassEmbedder;
        i += 1;
      } else if (arg === "--embed-url") {
        embedUrl = takeValue(arg, i);
        i += 1;
      } else if (arg === "--embed-model") {
        embedModel = takeValue(arg, i);
        i += 1;
      } else if (arg === "--inline-schemas") {
        const raw = takeValue(arg, i);
        i += 1;
        if (!/^-?\d+$/.test(raw.trim())) {
          throw new CompassOptionError(
            `Invalid --inline-schemas "${raw}". Expected an integer between 0 and 10.`,
          );
        }
        inlineSchemasTopN = Number.parseInt(raw.trim(), 10);
      } else if (arg === "--profile") {
        profile = takeValue(arg, i) as InternCompassProfile;
        i += 1;
      } else if (arg === "--provider") {
        provider = takeValue(arg, i) as InternCompassProvider;
        i += 1;
      } else if (arg === "--colab-gpu") {
        colabGpu = takeValue(arg, i);
        i += 1;
      } else if (arg === "--client") {
        client = takeValue(arg, i) as CompassClient;
        i += 1;
      } else if (arg === "--runner") {
        runner = takeValue(arg, i) as CompassRunner;
        i += 1;
      } else if (arg === "--config-path") {
        configPath = takeValue(arg, i);
        i += 1;
      } else if (arg === "--server-name") {
        serverName = takeValue(arg, i);
        i += 1;
      } else {
        throw new CompassOptionError(
          `unknown compass flag(s): ${arg}. Run "ollama-intern-mcp compass --help" for usage.`,
        );
      }
    }

    const gatewayConfig = buildInternCompassConfig({
      mode,
      servers,
      embedder,
      embedUrl,
      embedModel,
      inlineSchemasTopN,
      profile,
      provider,
      colabGpu,
      local,
      localServerPath,
    });

    const payload = client
      ? buildInternCompassClientConfig({
          client,
          runner,
          configPath,
          serverName,
        })
      : gatewayConfig;

    return {
      action: "compass",
      message: JSON.stringify(payload, null, 2),
      exitCode: 0,
    };
  } catch (err) {
    if (err instanceof CompassOptionError) {
      return {
        action: "error",
        message: `ollama-intern: ${err.message}`,
        exitCode: err.exitCode,
      };
    }
    throw err;
  }
}
