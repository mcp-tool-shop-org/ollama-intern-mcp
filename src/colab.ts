/**
 * Google Colab Compute Units provider for ollama-intern-mcp.
 *
 * Opt-in via `INTERN_PROVIDER=colab`. Runs a warm persistent `ollama serve`
 * daemon inside one or more Google Colab GPU VMs via `@mcptoolshop/colab-compute`
 * (defaults to `T4` 16 GB, the most consistently available Colab GPU, with
 * comma/auto capacity fallback chains and optional `2× T4` horizontal task
 * sharding + HTTP 412 auto-degrade).
 *
 * Zero-billing startup guarantee: constructing `ColabInternClient` or calling
 * `probe()` / `residency()` / `listModels()` before the first inference call
 * NEVER provisions a Colab VM. VMs boot lazily on the first `generate()`,
 * `chat()`, or `embed()` call and are stopped automatically on `close()`.
 */

import {
  COLAB_CARDS,
  ColabComputeError,
  ColabOllamaClient,
  ColabSessionManager,
  DEFAULT_CARD,
  isValidCard,
  parseCardChain,
  scrubColabSecrets,
  type CardShape,
  type ColabCard,
  type ColabExecutor,
  type ColabProbeResult,
} from "@mcptoolshop/colab-compute";
import type { Residency } from "./envelope.js";
import { InternError } from "./errors.js";
import type {
  ChatRequest,
  ChatResponse,
  EmbedRequest,
  EmbedResponse,
  GenerateRequest,
  GenerateResponse,
  OllamaClient,
} from "./ollama.js";
import type { Tier } from "./tiers.js";

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);

export interface ColabInternConfig {
  readonly cardChain: readonly ColabCard[];
  readonly shape: CardShape;
  readonly session: string;
  readonly workers: number;
  readonly autoStart: boolean;
  readonly stopOnExit: boolean;
  readonly minBalanceCu: number;
  readonly maxRateCuPerHr: number | null;
  readonly capCu: number | null;
  readonly wallMs: number | null;
  readonly keepAlive: string;
  readonly colabBin?: string;
}

export interface ColabInternClientOptions {
  /** Test seam — inject a fake CLI executor for zero-spend unit tests. */
  executor?: ColabExecutor;
  /** Optional clock provider for deterministic wall/spend tests. */
  now?: () => number;
  /** Optional stderr/diagnostic warning sink (defaults to console.error). */
  warn?: (line: string) => void;
}

export interface ColabInternStatus {
  readonly provider: "colab";
  readonly cardChain: readonly ColabCard[];
  readonly requestedWorkers: number;
  readonly activeWorkers: number;
  readonly activeSessions: readonly { session: string; card: ColabCard; shape: CardShape }[];
  readonly estimatedCuSpent: number;
}

export function isColabProviderEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const provider = (env.INTERN_PROVIDER ?? "").trim().toLowerCase();
  if (provider === "colab") return true;
  const legacy = (env.INTERN_COLAB_ENABLED ?? "").trim().toLowerCase();
  return TRUE_VALUES.has(legacy);
}

function parseBoolEnv(varName: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const norm = raw.trim().toLowerCase();
  if (TRUE_VALUES.has(norm)) return true;
  if (FALSE_VALUES.has(norm)) return false;
  throw new InternError(
    "CONFIG_INVALID",
    `Invalid boolean in ${varName}: '${raw}'`,
    `Set ${varName} to true/false (or 1/0, yes/no, on/off).`,
    false,
  );
}

function parseOptionalNumberEnv(
  varName: string,
  raw: string | undefined,
  opts: { min: number; integer?: boolean },
): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < opts.min || (opts.integer && !Number.isInteger(n))) {
    throw new InternError(
      "CONFIG_INVALID",
      `Invalid number in ${varName}: '${raw}'`,
      `Set ${varName} to a ${opts.integer ? "whole " : ""}number >= ${opts.min}.`,
      false,
    );
  }
  return n;
}

/**
 * Parse Colab provider configuration from env. Returns `null` when Colab is not
 * enabled (`INTERN_PROVIDER` unset or `local`/`ollama`). Throws `CONFIG_INVALID`
 * synchronously on malformed provider/GPU/shape/budget env vars.
 */
export function loadColabConfig(env: NodeJS.ProcessEnv = process.env): ColabInternConfig | null {
  const rawProvider = (env.INTERN_PROVIDER ?? "").trim().toLowerCase();
  if (rawProvider !== "" && rawProvider !== "local" && rawProvider !== "ollama" && rawProvider !== "colab") {
    throw new InternError(
      "CONFIG_INVALID",
      `Unknown INTERN_PROVIDER '${env.INTERN_PROVIDER}'`,
      "INTERN_PROVIDER must be 'local' (default) or 'colab'.",
      false,
    );
  }
  if (!isColabProviderEnabled(env)) return null;

  const rawGpu = env.INTERN_COLAB_GPU?.trim();
  if (rawGpu && rawGpu.toUpperCase() !== "AUTO") {
    const badTokens = rawGpu
      .split(",")
      .map((s) => s.trim().toUpperCase())
      .filter((t) => t.length === 0 || !isValidCard(t));
    if (badTokens.length > 0) {
      throw new InternError(
        "CONFIG_INVALID",
        `Invalid INTERN_COLAB_GPU value '${rawGpu}'`,
        "Set INTERN_COLAB_GPU to T4 (default), auto, L4, A100, G4, V5E1, V6E1, CPU, or a comma fallback chain like L4,T4.",
        false,
      );
    }
  }
  const cardChain: ColabCard[] = parseCardChain(rawGpu);

  const rawShape = (env.INTERN_COLAB_SHAPE ?? "standard").trim().toLowerCase();
  if (rawShape !== "standard" && rawShape !== "high-mem") {
    throw new InternError(
      "CONFIG_INVALID",
      `Invalid INTERN_COLAB_SHAPE '${env.INTERN_COLAB_SHAPE}'`,
      "INTERN_COLAB_SHAPE must be 'standard' or 'high-mem'.",
      false,
    );
  }

  const session = (env.INTERN_COLAB_SESSION ?? "ollama-intern").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(session)) {
    throw new InternError(
      "CONFIG_INVALID",
      `Invalid INTERN_COLAB_SESSION '${session}'`,
      "Session names must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$ (no leading dash or whitespace).",
      false,
    );
  }

  const primarySpec = COLAB_CARDS[cardChain[0]];
  const parsedWorkers = parseOptionalNumberEnv("INTERN_COLAB_WORKERS", env.INTERN_COLAB_WORKERS, {
    min: 1,
    integer: true,
  });
  const workers = Math.min(parsedWorkers ?? 1, Math.max(1, primarySpec.poolCeiling));

  const minBalanceCu =
    parseOptionalNumberEnv("INTERN_COLAB_MIN_BALANCE", env.INTERN_COLAB_MIN_BALANCE, { min: 0 }) ??
    1.0;
  const maxRateCuPerHr = parseOptionalNumberEnv("INTERN_COLAB_MAX_RATE", env.INTERN_COLAB_MAX_RATE, {
    min: 0.01,
  });
  const capCu = parseOptionalNumberEnv("INTERN_COLAB_CAP_CU", env.INTERN_COLAB_CAP_CU, {
    min: 0.01,
  });
  const wallMs = parseOptionalNumberEnv("INTERN_COLAB_WALL_MS", env.INTERN_COLAB_WALL_MS, {
    min: 1_000,
    integer: true,
  });

  const keepAlive = (env.INTERN_COLAB_KEEP_ALIVE ?? "15m").trim() || "15m";
  const colabBin = env.INTERN_COLAB_BIN?.trim() || undefined;

  return {
    cardChain,
    shape: rawShape,
    session,
    workers,
    autoStart: parseBoolEnv("INTERN_COLAB_AUTO_START", env.INTERN_COLAB_AUTO_START, true),
    stopOnExit: parseBoolEnv("INTERN_COLAB_STOP_ON_EXIT", env.INTERN_COLAB_STOP_ON_EXIT, true),
    minBalanceCu,
    maxRateCuPerHr,
    capCu,
    wallMs,
    keepAlive,
    ...(colabBin ? { colabBin } : {}),
  };
}

function mapColabError(err: unknown): InternError {
  if (err instanceof InternError) return err;
  if (err instanceof ColabComputeError) {
    const safeMsg = scrubColabSecrets(err.message);
    switch (err.code) {
      case "TIMEOUT":
      case "ABORTED":
        return new InternError(
          "OLLAMA_TIMEOUT",
          safeMsg,
          "Colab request timed out or was aborted. Retry or raise tier timeout if the model is still pulling on the Colab VM.",
          true,
        );
      case "AUTH_FAILED":
        return new InternError(
          "OLLAMA_AUTH_FAILED",
          safeMsg,
          "Authenticate Google Colab CLI (`colab login`) before using INTERN_PROVIDER=colab.",
          false,
        );
      case "MODEL_NOT_FOUND":
        return new InternError(
          "OLLAMA_MODEL_MISSING",
          safeMsg,
          "Verify the model identifier exists in Ollama's registry (`INTERN_TIER_*`).",
          false,
        );
      default:
        return new InternError(
          "OLLAMA_UNREACHABLE",
          safeMsg,
          `Colab compute backend error (${err.code}). Verify 'colab usage' and INTERN_COLAB_GPU (${DEFAULT_CARD} is most consistently available).`,
          err.retryable,
        );
    }
  }
  const message = scrubColabSecrets(err instanceof Error ? err.message : String(err));
  return new InternError(
    "OLLAMA_UNREACHABLE",
    `Colab backend failed: ${message}`,
    "Check Google Colab CLI login (`colab usage`) and GPU availability (`INTERN_COLAB_GPU=T4`).",
    false,
  );
}

const DEAD_WORKER_ERROR_CODES = new Set([
  "SESSION_NOT_FOUND",
  "EXEC_FAILED",
  "PROTOCOL_ERROR",
  "BOOTSTRAP_FAILED",
  "SESSION_PROVISION_FAILED",
]);

function isDeadWorkerError(err: unknown): boolean {
  return err instanceof ColabComputeError && DEAD_WORKER_ERROR_CODES.has(err.code);
}

/**
 * `OllamaClient` backed by Google Colab GPU VM(s) via `@mcptoolshop/colab-compute`.
 *
 * When `workers > 1` (e.g., `INTERN_COLAB_WORKERS=2` on `T4`), lazily provisions
 * up to `workers` VMs (`<session>-w1`, `<session>-w2`) and spreads concurrent
 * calls round-robin across active workers. If a secondary worker hits `HTTP 412`
 * pool ceiling or `HTTP 503` capacity, it degrades cleanly to the active worker(s).
 */
export class ColabInternClient implements OllamaClient {
  private readonly config: ColabInternConfig;
  private readonly manager: ColabSessionManager;
  private readonly warn: (line: string) => void;
  private readonly probeClient: ColabOllamaClient;
  private activeWorkers: ColabOllamaClient[] = [];
  private workerCursor = 0;
  private initPromise: Promise<ColabOllamaClient[]> | null = null;
  private closed = false;

  constructor(config: ColabInternConfig, options: ColabInternClientOptions = {}) {
    this.config = config;
    this.warn =
      options.warn ??
      ((line: string) => {
        // eslint-disable-next-line no-console
        console.error(line);
      });
    this.manager = new ColabSessionManager({
      executor: options.executor,
      colabBin: config.colabBin,
      minBalanceCu: config.minBalanceCu,
      maxRateCuPerHr: config.maxRateCuPerHr,
      capCu: config.capCu,
      wallMs: config.wallMs,
      autoStart: config.autoStart,
      stopOnExit: config.stopOnExit,
      now: options.now,
    });
    const firstSession = config.workers > 1 ? `${config.session}-w1` : config.session;
    this.probeClient = new ColabOllamaClient(this.manager, {
      session: firstSession,
      cardChain: config.cardChain,
      shape: config.shape,
      keepAlive: config.keepAlive,
    });
  }

  private sessionNameFor(index: number): string {
    return this.config.workers > 1 ? `${this.config.session}-w${index + 1}` : this.config.session;
  }

  private createWorkerClient(index: number): ColabOllamaClient {
    return new ColabOllamaClient(this.manager, {
      session: this.sessionNameFor(index),
      cardChain: this.config.cardChain,
      shape: this.config.shape,
      keepAlive: this.config.keepAlive,
    });
  }

  private evictDeadWorker(worker: ColabOllamaClient, err: unknown): void {
    if (!isDeadWorkerError(err)) return;
    const before = this.activeWorkers.length;
    this.activeWorkers = this.activeWorkers.filter((w) => w !== worker);
    if (this.activeWorkers.length !== before) {
      this.workerCursor =
        this.activeWorkers.length > 0 ? this.workerCursor % this.activeWorkers.length : 0;
      const code = err instanceof ColabComputeError ? err.code : "UNKNOWN";
      this.warn(
        `ollama-intern: evicted dead Colab worker '${worker.sessionName}' (${code}); ${this.activeWorkers.length} worker(s) remaining.`,
      );
    }
  }

  private async ensureWorkers(model: string, signal?: AbortSignal): Promise<ColabOllamaClient[]> {
    if (this.closed) {
      throw new InternError(
        "OLLAMA_UNREACHABLE",
        "Colab client has been closed",
        "Restart `ollama-intern-mcp` or run `colab sessions` to start a fresh Colab session (or unset INTERN_PROVIDER to fall back to local Ollama).",
        false,
      );
    }
    if (this.activeWorkers.length > 0) return this.activeWorkers;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const ready: ColabOllamaClient[] = [];
      const primary = this.createWorkerClient(0);
      try {
        await primary.ensureReady(model, signal);
        ready.push(primary);
      } catch (err) {
        throw mapColabError(err);
      }

      // Secondary horizontal shard workers (best-effort auto-degrade on 412/503).
      for (let i = 1; i < this.config.workers; i++) {
        const extra = this.createWorkerClient(i);
        try {
          await extra.ensureReady(model, signal);
          ready.push(extra);
        } catch (err) {
          if (
            err instanceof ColabComputeError &&
            (err.code === "POOL_CEILING_REACHED" ||
              err.code === "CAPACITY_UNAVAILABLE" ||
              err.code === "SESSION_PROVISION_FAILED")
          ) {
            this.warn(
              `ollama-intern: Colab worker ${i + 1}/${this.config.workers} degraded (${err.code}) — continuing with ${ready.length} worker(s).`,
            );
            break;
          }
          // Non-capacity error (e.g., cap/wall/auth): propagate cleanly after recording ready.
          this.activeWorkers = ready;
          throw mapColabError(err);
        }
      }

      this.activeWorkers = ready;
      return ready;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  private async pickWorker(model: string, signal?: AbortSignal): Promise<ColabOllamaClient> {
    const workers = await this.ensureWorkers(model, signal);
    const idx = this.workerCursor % workers.length;
    this.workerCursor = (this.workerCursor + 1) % workers.length;
    return workers[idx];
  }

  async generate(
    req: GenerateRequest,
    signal?: AbortSignal,
    _tier?: Tier,
  ): Promise<GenerateResponse> {
    const worker = await this.pickWorker(req.model, signal);
    try {
      // ColabOllamaClient.chat() forwards Ollama's `think` toggle natively;
      // route think-aware generate requests through /api/chat so Qwen 3 CoT
      // suppression works identically to local HttpOllamaClient.
      if (req.think !== undefined) {
        const messages = [
          ...(req.system ? [{ role: "system" as const, content: req.system }] : []),
          { role: "user" as const, content: req.prompt },
        ];
        const res = await worker.chat({
          model: req.model,
          messages,
          format: req.format,
          options: req.options,
          keep_alive: req.keep_alive ?? this.config.keepAlive,
          think: req.think,
          signal,
        });
        return {
          model: res.model,
          response: res.content,
          ...(res.thinking !== undefined ? { thinking: res.thinking } : {}),
          done: true,
          prompt_eval_count: res.promptEvalCount,
          eval_count: res.evalCount,
          total_duration: res.totalDurationNs,
          load_duration: res.loadDurationNs,
          eval_duration: res.evalDurationNs,
        };
      }

      const res = await worker.generate({
        model: req.model,
        prompt: req.prompt,
        system: req.system,
        format: req.format,
        options: req.options,
        keep_alive: req.keep_alive ?? this.config.keepAlive,
        signal,
      });
      return {
        model: res.model,
        response: res.response,
        done: res.done,
        prompt_eval_count: res.promptEvalCount,
        eval_count: res.evalCount,
        total_duration: res.totalDurationNs,
        load_duration: res.loadDurationNs,
        eval_duration: res.evalDurationNs,
      };
    } catch (err) {
      this.evictDeadWorker(worker, err);
      throw mapColabError(err);
    }
  }

  async chat(req: ChatRequest, signal?: AbortSignal, _tier?: Tier): Promise<ChatResponse> {
    const worker = await this.pickWorker(req.model, signal);
    try {
      const res = await worker.chat({
        model: req.model,
        messages: req.messages,
        format: req.format,
        options: req.options,
        keep_alive: req.keep_alive ?? this.config.keepAlive,
        think: req.think,
        signal,
      });
      return {
        model: res.model,
        message: { role: "assistant", content: res.content },
        done: true,
        prompt_eval_count: res.promptEvalCount,
        eval_count: res.evalCount,
      };
    } catch (err) {
      this.evictDeadWorker(worker, err);
      throw mapColabError(err);
    }
  }

  async embed(req: EmbedRequest, signal?: AbortSignal, _tier?: Tier): Promise<EmbedResponse> {
    const worker = await this.pickWorker(req.model, signal);
    try {
      const res = await worker.embed({
        model: req.model,
        input: req.input,
        keep_alive: req.keep_alive ?? this.config.keepAlive,
        signal,
      });
      return {
        model: res.model,
        embeddings: res.embeddings,
      };
    } catch (err) {
      this.evictDeadWorker(worker, err);
      throw mapColabError(err);
    }
  }

  async residency(model: string): Promise<Residency | null> {
    // Never boot a paid Colab VM solely to read residency.
    if (this.activeWorkers.length === 0) return null;
    try {
      const running = await this.activeWorkers[0].ps();
      const match = running.find(
        (m) => m.name === model || m.model === model || m.name.startsWith(`${model}:`),
      );
      if (!match) {
        return {
          in_vram: false,
          size_bytes: 0,
          size_vram_bytes: 0,
          evicted: true,
          expires_at: null,
        };
      }
      const sizeBytes = match.size ?? 0;
      const sizeVram = match.size_vram ?? 0;
      return {
        in_vram: sizeVram > 0,
        size_bytes: sizeBytes,
        size_vram_bytes: sizeVram,
        evicted: sizeBytes > 0 && sizeVram < sizeBytes,
        expires_at: match.expires_at ?? null,
      };
    } catch {
      return null;
    }
  }

  async probe(timeoutMs?: number): Promise<{ ok: boolean; reason?: string }> {
    try {
      // WSL + Google Colab OAuth HTTPS round-trip routinely takes 3–8s on cold start;
      // floor the probe timeout at 15s so doctor / startup probes don't false-timeout.
      const effectiveTimeoutMs = Math.max(timeoutMs ?? 15_000, 15_000);
      const result: ColabProbeResult = await this.probeClient.probe(
        undefined,
        effectiveTimeoutMs,
      );
      if (!result.reachable) {
        return {
          ok: false,
          reason: scrubColabSecrets(
            result.errorMessage ?? result.errorCode ?? "Colab CLI unreachable",
          ),
        };
      }
      if (
        result.usage?.balanceCu !== null &&
        result.usage?.balanceCu !== undefined &&
        result.usage.balanceCu < this.config.minBalanceCu
      ) {
        return {
          ok: false,
          reason: `Colab balance ${result.usage.balanceCu.toFixed(2)} CU is below INTERN_COLAB_MIN_BALANCE (${this.config.minBalanceCu} CU)`,
        };
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        reason: scrubColabSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async listModels(): Promise<string[]> {
    // Non-billing before first call: only query /api/tags once a worker is up.
    if (this.activeWorkers.length === 0) return [];
    try {
      const tags = await this.activeWorkers[0].tags();
      return tags.map((t) => t.name || t.model || "").filter((id) => id.length > 0);
    } catch {
      return [];
    }
  }

  async listLoadedModels(): Promise<string[]> {
    // Non-billing before first call: only query /api/ps once a worker is up.
    if (this.activeWorkers.length === 0) return [];
    try {
      const running = await this.activeWorkers[0].ps();
      return running.map((m) => m.name || m.model || "").filter((id) => id.length > 0);
    } catch {
      return [];
    }
  }

  status(): ColabInternStatus {
    const owned = this.manager.getManagedSessions();
    return {
      provider: "colab",
      cardChain: this.config.cardChain,
      requestedWorkers: this.config.workers,
      activeWorkers: this.activeWorkers.length,
      activeSessions: owned.map((s) => ({ session: s.name, card: s.card, shape: s.shape })),
      estimatedCuSpent: this.manager.getEstimatedCuSpent(),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.activeWorkers = [];
    this.initPromise = null;
    await this.manager.stopAllOwned();
  }
}
