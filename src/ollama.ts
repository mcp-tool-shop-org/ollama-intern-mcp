/**
 * Ollama HTTP client — generate, embed, residency probe (/api/ps).
 *
 * Every call is guarded by the global semaphore. Timeouts via AbortController.
 * Residency probe runs on every call so the envelope can surface eviction
 * without the caller asking. This is what prevents silent 5–10× slowdowns
 * from hiding behind polished output.
 */

import { ollamaSemaphore } from "./semaphore.js";
import { InternError } from "./errors.js";
import type { Residency } from "./envelope.js";
import type { Logger } from "./observability.js";
import { timestamp } from "./observability.js";
import type { Tier } from "./tiers.js";

/**
 * Mint a fresh `call_id` for a single Ollama HTTP attempt (Phase 7 /
 * FT-001). `call_id` is the SUB-ID for HTTP-call events — narrower than
 * `run_id` (one per tool call) so that a tool issuing N HTTP calls (a
 * pack step running extract twice, a retry ladder firing on 5xx) can
 * have each attempt distinctly identified in the log.
 *
 * Format: `call_<8-hex>`. Shorter than `run_id` because call_ids appear
 * many-to-one under a run_id and the join key for human-grep is run_id.
 * Local-only correlation handle, not security-bearing — Math.random is
 * sufficient, no need to pay the crypto.randomUUID() cost on every
 * HTTP attempt.
 */
function mintCallId(): string {
  // 32-bit random → 8 lowercase hex chars. Same padStart guard as run_id
  // mint to handle the case where the leading random byte was 0.
  const hex = Math.floor(Math.random() * 0xffffffff)
    .toString(16)
    .padStart(8, "0");
  return `call_${hex}`;
}

const API_TIMEOUT_MS = 10_000;

/**
 * Maximum aggregate size (bytes/chars) of dominant payload fields for a
 * single Ollama POST. JSON.stringify on a 2GB body roughly doubles peak
 * memory at serialization time and can OOM-kill the process before
 * fetch() ever sees the request. 50MB is conservative — local Ollama is
 * VRAM-bound, not bandwidth-bound, and a real call that big has almost
 * certainly already exceeded the model's context window. Bumping this
 * cap requires evidence of a legitimate workload that needs it.
 *
 * Field set scanned: `prompt` (generate), `input` (embed; string or
 * string[]), `messages[].content` (chat). Other fields are small
 * primitives whose contribution is negligible.
 */
const MAX_PAYLOAD_BYTES = 50 * 1024 * 1024;

/**
 * Transient-failure retry policy. Local Ollama normally responds in a few ms;
 * the one-in-a-while failure is a cold-load race, a momentary 5xx while the
 * server is loading a model, or a transient connection reset. Three attempts
 * with exponential backoff (200ms, 400ms, 800ms) plus ±20% jitter is enough
 * to smooth those out without letting a truly-dead Ollama hide behind "please
 * wait" — total worst case ~1.4s before the caller sees the error.
 *
 * Do NOT retry 4xx (including the 404 OLLAMA_MODEL_MISSING path) except 429,
 * which is rare on a local instance but safe to treat as transient.
 */
const RETRY_MAX_ATTEMPTS = 3;
const RETRY_BASE_DELAYS_MS = [200, 400, 800];
const RETRY_JITTER_PCT = 0.2;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      const err = new Error("Aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortedAsTimeout(): InternError {
  return new InternError(
    "OLLAMA_TIMEOUT",
    "Ollama request aborted",
    "Tier timeout fired — see fallback in envelope. Increase the tier's timeout via INTERN_TIER_*_TIMEOUT_MS if the cause is cold-load.",
    true,
  );
}

/**
 * Test seam — when set (via setTestBackoff), the retry wrapper uses this
 * delay instead of the production ladder. Keeps retry tests fast without
 * monkeypatching global setTimeout.
 */
let testBackoffMs: number | null = null;
export function setTestBackoff(ms: number | null): void {
  testBackoffMs = ms;
}

/** Test seam — pass 0 for deterministic tests. Jitter is ±RETRY_JITTER_PCT. */
function backoffDelayMs(attemptIdx: number, jitterPct: number = RETRY_JITTER_PCT): number {
  const base = RETRY_BASE_DELAYS_MS[attemptIdx] ?? RETRY_BASE_DELAYS_MS[RETRY_BASE_DELAYS_MS.length - 1];
  const jitter = base * jitterPct * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

/**
 * True if the error should cause a retry. Transient buckets:
 *   - 5xx response from Ollama
 *   - 429 Too Many Requests
 *   - Low-level connection errors (ECONNRESET, ECONNREFUSED, ETIMEDOUT, EPIPE,
 *     fetch "TypeError: fetch failed" chain, etc.)
 * 4xx (other than 429) and AbortError are not retried — the caller already
 * has a definitive signal.
 */
function isTransient(err: unknown): boolean {
  if (err instanceof TransientHttpError) return true;
  if (err instanceof InternError) {
    // InternError thrown below for non-transient paths (404 model missing) —
    // retry only those we flagged retryable=true AND marked transient.
    return false;
  }
  if (err instanceof Error) {
    if (err.name === "AbortError") return false;
    const code = (err as NodeJS.ErrnoException).code;
    if (code && ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN"].includes(code)) return true;
    // `fetch` wraps network errors in a generic "fetch failed" TypeError.
    if (err.message && /fetch failed|network|socket hang up/i.test(err.message)) return true;
  }
  return false;
}

/** Internal signal from post() to the retry wrapper — HTTP 5xx/429 responses. */
class TransientHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly bodyPreview: string,
  ) {
    super(`Ollama returned ${status}: ${bodyPreview}`);
    this.name = "TransientHttpError";
  }
}

/**
 * Optional logger for HTTP-level observability events (semaphore waits,
 * residency probe failures). Set once at startup from index.ts; remains
 * null in tests, where those events aren't meaningful. Keeping this as a
 * module-level hook avoids threading a logger through every fetch call
 * site — these events are environmental, not per-request.
 */
let sideLogger: Logger | null = null;
export function setClientLogger(logger: Logger | null): void {
  sideLogger = logger;
}

/**
 * Active profile name for side-event enrichment (semaphore:wait). Set once
 * at startup alongside the logger; nullable because tests don't need it.
 */
let sideProfileName: string | null = null;
export function setClientProfileName(name: string | null): void {
  sideProfileName = name;
}

export interface GenerateRequest {
  model: string;
  prompt: string;
  system?: string;
  format?: "json";
  stream?: boolean;
  options?: {
    temperature?: number;
    num_predict?: number;
    top_p?: number;
    /**
     * Ollama context-window size in tokens (added v2.4.0). When omitted,
     * Ollama uses the model-loaded default (typically 2048-32768 depending
     * on the model). The MCP server resolves this from the active
     * profile's per-tier `num_ctx` map and only sets it when the profile
     * explicitly specifies a value for the calling tier — preserving
     * v2.3.0 behavior when unset. Smaller `num_ctx` keeps mid-sized
     * models in constrained VRAM (RTX 5080 16GB workhorse case).
     */
    num_ctx?: number;
  };
  /**
   * Thinking-mode toggle (Ollama 2026 API, added for Qwen 3 / DeepSeek R1 / etc.).
   * `false` suppresses CoT and keeps the `response` field tight; `true` lets
   * the model reason before answering (CoT goes into the `thinking` response
   * field, not `response`). Non-thinking models (e.g. hermes3:8b) ignore it.
   *
   * Load-bearing on Qwen 3: leaving thinking on for short-output tasks
   * (classify/extract/triage/summarize) causes `response` to come back empty
   * when num_predict gets consumed by thinking tokens. The prompt-level
   * `/no_think` soft-switch is IGNORED by Ollama — only this field works.
   */
  think?: boolean;
  /** Keep model resident for this long. "-1" = forever. */
  keep_alive?: string | number;
}

export interface GenerateResponse {
  model: string;
  response: string;
  /**
   * CoT content, populated when the request had think=true and the model
   * supports thinking. Separate from `response` — never concatenate.
   */
  thinking?: string;
  done: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
  total_duration?: number;
  load_duration?: number;
  eval_duration?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  format?: "json";
  stream?: boolean;
  options?: GenerateRequest["options"];
  /**
   * Thinking-mode toggle — same semantics as GenerateRequest.think. Without
   * this field the chat path could never suppress CoT, so a thinking model
   * (e.g. minimax-m3:cloud) burned the entire num_predict budget on thinking
   * tokens and returned an empty `message.content` (observed live 2026-06-09
   * against Ollama Cloud). Non-thinking models ignore the field.
   */
  think?: boolean;
  keep_alive?: string | number;
}

export interface ChatResponse {
  model: string;
  message: ChatMessage;
  done: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
}

export interface EmbedRequest {
  model: string;
  input: string | string[];
  keep_alive?: string | number;
}

export interface EmbedResponse {
  model: string;
  embeddings: number[][];
}

export interface PsModel {
  name: string;
  model: string;
  size: number;
  size_vram: number;
  digest: string;
  expires_at: string;
}

export interface PsResponse {
  models: PsModel[];
}

/**
 * One entry of `/api/tags` — the model CATALOG. On a local host this is the
 * pulled-models list; on the cloud host it is the list of cloud model ids
 * currently served. Only `name`/`model` are load-bearing here (the endpoint
 * also returns size/digest/details, which we deliberately do not model:
 * nothing downstream reads them and a narrower type is a smaller lie).
 */
export interface TagsModel {
  name?: string;
  model?: string;
}

export interface TagsResponse {
  models?: TagsModel[];
}

export interface OllamaClient {
  /**
   * `tier` (added Stage C / F-004) is OPTIONAL context that lets the HTTP
   * layer label `semaphore:wait` events with the originating tier
   * (instant/workhorse/deep/embed). Without it, operators reading the
   * log_tail see `tier: 'unknown'` on every queued call — defeating the
   * "this MCP is slow because the deep tier is queueing" diagnosis.
   * Backward-compat: omitting `tier` preserves the prior call shape.
   */
  generate(req: GenerateRequest, signal?: AbortSignal, tier?: Tier): Promise<GenerateResponse>;
  chat(req: ChatRequest, signal?: AbortSignal, tier?: Tier): Promise<ChatResponse>;
  embed(req: EmbedRequest, signal?: AbortSignal, tier?: Tier): Promise<EmbedResponse>;
  residency(model: string): Promise<Residency | null>;
  /** Reachability probe — no retry, short timeout. Used at startup. */
  probe(timeoutMs?: number): Promise<{ ok: boolean; reason?: string }>;
  /**
   * The backend's model CATALOG (`/api/tags`) — pulled models on a local
   * host, served cloud ids on the cloud host (F-2d685731).
   *
   * `probe()` for kind:'cloud' already GETs this exact endpoint and throws
   * the body away, so nothing ever checked INTERN_CLOUD_MODEL /
   * INTERN_CLOUD_DEEP_MODEL (or a verify_claims juror id) against the list
   * of ids that actually exist. The result was that a retired or typo'd
   * cloud id — and the repo's own comments record that cloud ids rotate
   * server-side (the 2026-06-09 minimax-m3 incident) — was discovered only
   * by paying for a call that degraded to the small local model.
   *
   * OPTIONAL on the interface, on purpose: ~25 test doubles and the corpus
   * embed mocks implement `OllamaClient` directly, and a required method
   * would break every one of them for a capability none of them exercise.
   * Callers duck-type it (`client.listModels?.()`) and treat absence the
   * same as a failed fetch — REPORT, never enforce. A catalog that can't be
   * read must never block startup, flip `healthy`, or refuse a call the
   * backend would have served.
   */
  listModels?(): Promise<string[]>;
}

/**
 * Normalize an OLLAMA_HOST value.
 *
 * Ollama's CLI accepts `127.0.0.1:11434` (no scheme) and routes Windows users
 * often set it that way. fetch() requires a full URL, so we coerce anything
 * that looks like host[:port] into a proper http:// URL, and strip trailing
 * slashes so path concatenation stays clean.
 */
// By design, arbitrary host URLs are permitted for local-first MCP usage.
// Scoping `OLLAMA_HOST` (private network, loopback, tunnel, etc.) is an
// operator responsibility — no SSRF-style validation is applied here.
export function normalizeOllamaHost(raw: string | undefined): string {
  const fallback = "http://127.0.0.1:11434";
  const value = (raw ?? "").trim();
  if (!value) return fallback;
  const withScheme = /^https?:\/\//i.test(value) ? value : `http://${value}`;
  // Strip ALL trailing slashes with a linear-time loop. A `/\/+$/` regex is the
  // canonical polynomial-ReDoS shape (the unbounded `+` backtracks against the
  // end anchor); `endsWith`/`slice` can't backtrack and is behaviourally
  // identical ("http://h///" -> "http://h").
  let trimmed = withScheme;
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  // Validate port range if one is present. An out-of-range port lands as a
  // 'Invalid URL' error deep inside fetch() which turns into a generic
  // "Failed to reach Ollama" — CONFIG_INVALID at startup is the honest signal.
  try {
    const url = new URL(trimmed);
    if (url.port !== "") {
      const port = Number(url.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new InternError(
          "CONFIG_INVALID",
          `Invalid OLLAMA_HOST port: '${url.port}' (got from '${raw}')`,
          "OLLAMA_HOST port must be an integer between 1 and 65535. Example: http://127.0.0.1:11434",
          false,
        );
      }
    }
  } catch (err) {
    if (err instanceof InternError) throw err;
    throw new InternError(
      "CONFIG_INVALID",
      `Invalid OLLAMA_HOST URL: '${raw}'`,
      "OLLAMA_HOST must be a host[:port] or full http(s):// URL. Example: http://127.0.0.1:11434",
      false,
    );
  }
  return trimmed;
}

/**
 * True when a normalized base URL points at the local loopback interface.
 * Used to refuse attaching a cloud Bearer key to a LOCAL Ollama — sending an
 * `Authorization` header to 127.0.0.1:11434 returns 403, a footgun for
 * operators who `export OLLAMA_API_KEY` globally. Best-effort: a parse
 * failure returns false (treat as remote) so valid remote hosts never
 * silently lose their auth header.
 */
function isIpv4Loopback(host: string): boolean {
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
}

function isIpv6Loopback(host: string): boolean {
  if (host === "::1") return true;
  // Expanded loopback: 0:0:0:0:0:0:0:1 (with optional leading zeros per group).
  if (/^(?:0{1,4}:){7}0{0,3}1$/.test(host)) return true;
  // IPv4-mapped IPv6 loopback: ::ffff:127.x.y.z (dotted) or ::ffff:7fXX:XXXX (hex,
  // which Node's WHATWG URL parser produces for http://[::ffff:127.0.0.1]).
  const mappedPrefix = /^(?:::|0{1,4}:0{1,4}:0{1,4}:0{1,4}:0{1,4}:)ffff:(.+)$/.exec(host);
  if (mappedPrefix) {
    const tail = mappedPrefix[1];
    if (isIpv4Loopback(tail)) return true;
    if (/^7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(tail)) return true;
  }
  return false;
}

export function isLoopbackHost(baseUrl: string): boolean {
  try {
    let host = new URL(baseUrl).hostname.toLowerCase();
    // Strip IPv6 square brackets preserved by Node's URL.hostname (e.g. "[::1]").
    if (host.startsWith("[") && host.endsWith("]")) {
      host = host.slice(1, -1);
    }
    // Strip trailing FQDN dot (e.g. "localhost.").
    if (host.endsWith(".")) {
      host = host.slice(0, -1);
    }
    return (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "0.0.0.0" ||
      isIpv4Loopback(host) ||
      isIpv6Loopback(host)
    );
  } catch {
    return false;
  }
}

/**
 * Construction options for HttpOllamaClient. The legacy bare-`string` form
 * (a baseUrl) is still accepted for backward-compat with existing callers and
 * tests; the options object adds cloud auth + cloud-aware probe behavior.
 */
export interface OllamaClientOptions {
  /** Base URL (host[:port] or full http(s)://). Falls back to OLLAMA_HOST then loopback. */
  baseUrl?: string;
  /**
   * Bearer API key for Ollama Cloud (https://ollama.com). When set AND the
   * resolved host is NOT loopback, an `Authorization: Bearer <key>` header is
   * attached to every request. Never sent to a localhost host (see
   * isLoopbackHost).
   */
  apiKey?: string;
  /**
   * Backend kind. 'cloud' changes the two behaviors that are local-only on
   * the Ollama API: residency() returns null (no /api/ps on the stateless
   * cloud host) and probe() hits /api/tags instead of /api/ps. Default 'local'.
   */
  kind?: "local" | "cloud";
}

export class HttpOllamaClient implements OllamaClient {
  private baseUrl: string;
  private apiKey?: string;
  private kind: "local" | "cloud";
  constructor(opts?: string | OllamaClientOptions) {
    const o: OllamaClientOptions = typeof opts === "string" ? { baseUrl: opts } : (opts ?? {});
    this.baseUrl = normalizeOllamaHost(o.baseUrl ?? process.env.OLLAMA_HOST);
    this.kind = o.kind ?? "local";
    // Loopback-filter the key in the constructor so every downstream request
    // path (post / get / probe) is auth-correct without re-checking.
    this.apiKey = o.apiKey && !isLoopbackHost(this.baseUrl) ? o.apiKey : undefined;
  }

  /**
   * Build request headers, adding the cloud Bearer auth header when an apiKey
   * is configured (already loopback-filtered in the constructor). `extra`
   * lets POST merge in Content-Type without duplicating the auth logic.
   */
  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      ...(extra ?? {}),
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
    };
  }

  async generate(req: GenerateRequest, signal?: AbortSignal, tier?: Tier): Promise<GenerateResponse> {
    return this.post<GenerateRequest, GenerateResponse>("/api/generate", { ...req, stream: false }, signal, tier);
  }

  async chat(req: ChatRequest, signal?: AbortSignal, tier?: Tier): Promise<ChatResponse> {
    return this.post<ChatRequest, ChatResponse>("/api/chat", { ...req, stream: false }, signal, tier);
  }

  async embed(req: EmbedRequest, signal?: AbortSignal, tier?: Tier): Promise<EmbedResponse> {
    return this.post<EmbedRequest, EmbedResponse>("/api/embed", req, signal, tier);
  }

  async residency(model: string): Promise<Residency | null> {
    // Cloud is a stateless managed service — /api/ps (local VRAM residency)
    // is meaningless and undocumented there. Report null honestly rather
    // than hitting a remote endpoint that doesn't model residency.
    if (this.kind === "cloud") return null;
    try {
      const ps = await this.get<PsResponse>("/api/ps");
      const hit = ps.models.find((m) => m.name === model || m.model === model);
      if (!hit) return null;
      const evicted = hit.size_vram < hit.size;
      return {
        in_vram: !evicted,
        size_bytes: hit.size,
        size_vram_bytes: hit.size_vram,
        evicted,
        expires_at: hit.expires_at ?? null,
      };
    } catch (err) {
      // Silent probe failure here is what poisoned tier selection in
      // Stage B: operator sees a weird tier choice and has no hint why.
      // Emit a single console.error (stderr, not the envelope — the caller
      // already got a null, which is load-bearing behavior) so the reason
      // (network, auth, 404, malformed JSON) is visible.
      const endpoint = `${this.baseUrl}/api/ps`;
      const message = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console
      console.error(
        `ollama-intern: residency probe failed for model="${model}" at ${endpoint} — ${message}`,
      );
      return null;
    }
  }

  private async post<TReq, TRes>(
    path: string,
    body: TReq,
    signal?: AbortSignal,
    tier?: Tier,
  ): Promise<TRes> {
    // Mint a per-HTTP-attempt `call_id` (Phase 7 / FT-001). One mint per
    // post() entry — retry attempts inside postWithRetry share the same
    // call_id because they target the same logical "call" (the retry
    // ladder is an implementation detail of one user-initiated attempt).
    // Routing the call_id through the semaphore:wait event lets an
    // operator join "the wait that happened" with "the call that was
    // queued waiting" without timestamp guesswork.
    const callId = mintCallId();
    // Before acquiring, peek at the gate. If we'd block, emit a single
    // semaphore:wait event with queue depth + rough wait estimate so an
    // operator debugging "why was this slow?" has the context they need.
    //
    // F-004 — `tier` is now threaded from the call site so the operator
    // sees a meaningful label (instant/workhorse/deep/embed) instead of
    // 'unknown'. Call sites that haven't been updated yet still default
    // to 'unknown' (backward-compat); the SourceOfTruth is the caller.
    //
    // FT-001 — `op` + `call_id` are added as top-level fields so the
    // semaphore_wait event for this HTTP attempt joins to the
    // corresponding `chat`/`embeddings` event by call_id. The legacy
    // `kind: 'semaphore:wait'` discriminator is preserved (callers
    // filtering on kind keep working); the new fields are additive.
    if (sideLogger !== null && ollamaSemaphore.wouldBlock) {
      const snap = ollamaSemaphore.snapshot();
      void sideLogger.log({
        kind: "semaphore:wait",
        ts: timestamp(),
        op: "semaphore_wait",
        call_id: callId,
        tier: tier ?? "unknown",
        queue_depth: snap.queue_depth,
        in_flight: snap.in_flight,
        expected_wait_ms: snap.expected_wait_ms,
        ...(sideProfileName ? { profile_name: sideProfileName } : {}),
      });
    }
    let release: () => void;
    try {
      // H1: pass the tier-timeout signal so a call still QUEUED for a permit
      // can be cancelled. Without it, a fired tier timeout couldn't dequeue
      // the waiter — the call hung until an unrelated holder released (far
      // past its budget), then failed instantly on the already-aborted signal.
      release = await ollamaSemaphore.acquire(signal);
    } catch (err) {
      // Abort-while-queued → the same OLLAMA_TIMEOUT the fetch-abort path
      // emits, so runWithTimeoutAndFallback and the routing breaker classify
      // it uniformly (transient → fall back) instead of hanging or surfacing
      // a raw AbortError.
      if (err instanceof Error && err.name === "AbortError") {
        throw new InternError(
          "OLLAMA_TIMEOUT",
          "Ollama request aborted while queued for a concurrency permit",
          "The tier timeout fired before a permit was free — the call was dequeued, not run. Reduce concurrent load (INTERN_MAX_CONCURRENT), raise the tier timeout, or check for a wedged in-flight call ('ollama ps').",
          true,
        );
      }
      throw err;
    }
    try {
      return await this.postWithRetry<TReq, TRes>(path, body, signal);
    } finally {
      release();
    }
  }

  /**
   * Retry wrapper around one HTTP attempt. Transient errors (5xx, 429,
   * connection resets) retry up to RETRY_MAX_ATTEMPTS with exponential
   * backoff + jitter. Definitive failures (4xx model missing, AbortError from
   * a tier timeout) throw immediately. The final thrown InternError includes
   * the attempt count in its hint so operators know retries happened.
   */
  private async postWithRetry<TReq, TRes>(
    path: string,
    body: TReq,
    signal?: AbortSignal,
  ): Promise<TRes> {
    let attempt = 0;
    let lastErr: unknown;
    while (attempt < RETRY_MAX_ATTEMPTS) {
      try {
        return await this.postOnce<TReq, TRes>(path, body, signal);
      } catch (err) {
        lastErr = err;
        // Definitive — no retry.
        if (err instanceof InternError) throw err;
        if (err instanceof Error && err.name === "AbortError") {
          throw abortedAsTimeout();
        }
        if (!isTransient(err)) break;
        attempt++;
        if (attempt >= RETRY_MAX_ATTEMPTS) break;
        // Abortable backoff: a tier/cloud timer that fires during the 200–800ms
        // sleep must surface as OLLAMA_TIMEOUT, not wait out the delay then map
        // lastErr (often TransientHttpError) to OLLAMA_UNREACHABLE.
        if (signal?.aborted) throw abortedAsTimeout();
        try {
          await sleep(testBackoffMs ?? backoffDelayMs(attempt - 1), signal);
        } catch (sleepErr) {
          if (sleepErr instanceof Error && sleepErr.name === "AbortError") {
            throw abortedAsTimeout();
          }
          throw sleepErr;
        }
      }
    }
    // All attempts exhausted (or single definitive non-Intern failure that
    // isn't transient). Map to InternError with the attempt count surfaced.
    if (lastErr instanceof TransientHttpError) {
      throw new InternError(
        "OLLAMA_UNREACHABLE",
        `Ollama returned ${lastErr.status}: ${lastErr.bodyPreview}`,
        `Check that Ollama is running ('ollama serve') and reachable at OLLAMA_HOST (default http://127.0.0.1:11434). Retried ${attempt}× with backoff; Ollama unreachable.`,
        true,
      );
    }
    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    throw new InternError(
      "OLLAMA_UNREACHABLE",
      `Failed to reach Ollama: ${msg}`,
      `Check that Ollama is running ('ollama serve') and reachable at OLLAMA_HOST (default http://127.0.0.1:11434). Retried ${attempt}× with backoff; Ollama unreachable.`,
      true,
    );
  }

  /** One HTTP attempt — raises InternError for definitive 4xx, TransientHttpError for 5xx/429, raw for network. */
  private async postOnce<TReq, TRes>(path: string, body: TReq, signal?: AbortSignal): Promise<TRes> {
    // F-003 — payload size guard. JSON.stringify on a multi-MB body
    // doubles memory usage at serialization time and can OOM-kill the
    // process before fetch() ever sees it. We pre-check the dominant
    // fields (prompt + input + messages) and refuse loudly with the
    // operator-actionable field sizes; the threshold is conservative
    // because local Ollama is already constrained by VRAM, not bandwidth.
    //
    // We name the payload fields a generic Ollama POST might carry; the
    // shape is duck-typed because postOnce is generic over TReq.
    const probe = body as Partial<{
      prompt: string;
      input: string | string[];
      messages: Array<{ content?: string }>;
    }>;
    const promptLen = typeof probe.prompt === "string" ? probe.prompt.length : 0;
    let inputLen = 0;
    if (typeof probe.input === "string") {
      inputLen = probe.input.length;
    } else if (Array.isArray(probe.input)) {
      for (const s of probe.input) {
        if (typeof s === "string") inputLen += s.length;
      }
    }
    const messagesCount = Array.isArray(probe.messages) ? probe.messages.length : 0;
    let messagesLen = 0;
    if (Array.isArray(probe.messages)) {
      for (const m of probe.messages) {
        if (m && typeof m.content === "string") messagesLen += m.content.length;
      }
    }
    const dominantSize = promptLen + inputLen + messagesLen;
    if (dominantSize > MAX_PAYLOAD_BYTES) {
      throw new InternError(
        "SCHEMA_INVALID",
        `Request payload exceeds ${MAX_PAYLOAD_BYTES} bytes (computed ~${dominantSize} bytes from prompt+input+messages).`,
        `Reduce the input size or split into multiple calls. Largest fields: prompt=${promptLen}, input=${inputLen}, messages=${messagesCount} items (~${messagesLen} content chars). Local Ollama is VRAM-bound; a payload this large will OOM before inference starts.`,
        false,
      );
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (res.status === 404) {
        // H3: a cloud client's 404 means the pinned CLOUD model id was not
        // found — Ollama Cloud rotates/retires cloud ids server-side with no
        // local change, so 'ollama pull' is the WRONG remedy there; the fix is
        // INTERN_CLOUD_MODEL / INTERN_CLOUD_DEEP_MODEL. Two inline throws (not a
        // hint variable) keep the grep-based errorHintQuality test able to see
        // both hint literals.
        if (this.kind === "cloud") {
          throw new InternError(
            "OLLAMA_MODEL_MISSING",
            `Model not found (404): ${text}`,
            "The pinned CLOUD model was not found (404) — Ollama Cloud may have retired the id (cloud model ids rotate server-side). Set INTERN_CLOUD_MODEL / INTERN_CLOUD_DEEP_MODEL to a current id from https://ollama.com/search?c=cloud, or run `ollama-intern-mcp doctor --cloud-check` to have the server check the live catalog for you and name the nearest live id (cloud models are served remotely, not downloaded to your machine). The server falls back to local meanwhile (degrade_reason: cloud_model_missing).",
            false,
          );
        }
        throw new InternError(
          "OLLAMA_MODEL_MISSING",
          `Model not found (404): ${text}`,
          "Run 'ollama pull <model>' for the model named by your INTERN_PROFILE (check tiers in README or `intern profile`). See the full tier list in the README.",
          false,
        );
      }
      // 5xx and 429 are transient — signal the retry wrapper with a typed
      // error so it can back off rather than failing immediately.
      if (res.status >= 500 || res.status === 429) {
        throw new TransientHttpError(res.status, text.slice(0, 200));
      }
      // 401/403 — cloud auth failure. Distinct code (not OLLAMA_UNREACHABLE)
      // so the routing layer can treat a bad key as a sticky misconfiguration
      // that surfaces loudly, instead of a transient outage that auto-recovers.
      // retryable=false: a bad/expired key fails identically on every retry.
      if (res.status === 401 || res.status === 403) {
        throw new InternError(
          "OLLAMA_AUTH_FAILED",
          `Ollama returned ${res.status}: ${text}`,
          "Cloud auth failed — check OLLAMA_API_KEY (manage at https://ollama.com/settings/keys). Note: a Bearer key sent to a LOCAL Ollama also 403s, so don't set OLLAMA_API_KEY for a localhost host.",
          false,
        );
      }
      // Other 4xx — definitive rejection, not a reachability failure.
      // retryable=false: the same payload will be refused again. Keep
      // OLLAMA_UNREACHABLE for the error-code surface (no new ErrorCode) but
      // the hint must not claim Ollama is down — status named, request rejected.
      throw new InternError(
        "OLLAMA_UNREACHABLE",
        `Ollama returned ${res.status}: ${text}`,
        `Request rejected with HTTP ${res.status}. The request was refused by the server; retrying the same payload will fail the same way. This is not an Ollama outage.`,
        false,
      );
    }
    // F-002 — guard JSON parse on 200 OK responses. A corp proxy /
    // captive portal / misconfigured load balancer that returns 200 +
    // HTML used to surface as a bare SyntaxError ("Unexpected token <
    // in JSON"), bypassing OLLAMA_UNREACHABLE mapping. Read as text
    // first, then try to parse; on failure raise an InternError with
    // the response Content-Type, status, and a first-200-char preview
    // so the operator can see exactly what came back instead of JSON.
    const text = await res.text();
    try {
      return JSON.parse(text) as TRes;
    } catch {
      const contentType = res.headers.get("content-type") ?? "unknown";
      throw new InternError(
        "OLLAMA_UNREACHABLE",
        `Ollama returned non-JSON response (Content-Type: ${contentType}, status ${res.status}). First 200 chars: ${text.slice(0, 200)}`,
        `Check that OLLAMA_HOST points to an Ollama server and not a proxy/captive portal that intercepts requests. Run: curl ${this.baseUrl}/api/tags to verify the host responds with JSON.`,
        true,
      );
    }
  }

  /**
   * Lightweight reachability probe used at server startup. Hits /api/ps with
   * a short timeout — if Ollama isn't up yet, we want a clear stderr message
   * without blocking server startup. Returns true if reachable, false on any
   * error (including 4xx/5xx/connection/timeout).
   */
  async probe(timeoutMs: number = 5000): Promise<{ ok: boolean; reason?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    // Cloud has no /api/ps; /api/tags lists available cloud models and is the
    // documented reachability surface. It also exercises the Bearer header,
    // so a 401/403 here is a clear auth signal at startup.
    const probePath = this.kind === "cloud" ? "/api/tags" : "/api/ps";
    try {
      const res = await fetch(`${this.baseUrl}${probePath}`, {
        headers: this.headers(),
        signal: controller.signal,
      });
      if (res.ok) return { ok: true };
      return { ok: false, reason: `HTTP ${res.status}` };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const name = err instanceof Error ? err.name : "Error";
      return { ok: false, reason: name === "AbortError" ? `timeout after ${timeoutMs}ms` : msg };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Model catalog via `/api/tags` (F-2d685731). Same endpoint the cloud
   * `probe()` already hits — this one keeps the body.
   *
   * Returns the de-duplicated ids exactly as the backend spells them
   * (`hermes3:8b`, `mistral-large-3:675b-cloud`). Entries carry `name` and
   * `model`; both are collected because the cloud host and older local
   * Ollama builds have not always populated the same one, and a catalog
   * check that silently misses half the list is worse than no check.
   *
   * Throws on an unreachable/HTTP-error host (via `get`) — every caller is
   * a REPORTING path and must catch, per the interface contract.
   */
  async listModels(): Promise<string[]> {
    const tags = await this.get<TagsResponse>("/api/tags");
    const out = new Set<string>();
    for (const m of tags.models ?? []) {
      if (typeof m?.name === "string" && m.name !== "") out.add(m.name);
      if (typeof m?.model === "string" && m.model !== "") out.add(m.model);
    }
    return [...out];
  }

  private async get<T>(path: string): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        headers: this.headers(),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new InternError(
          "OLLAMA_UNREACHABLE",
          `Ollama GET ${path} → ${res.status}`,
          "Check that 'ollama serve' is running and OLLAMA_HOST is reachable (default http://127.0.0.1:11434).",
          true,
        );
      }
      return (await res.json()) as T;
    } finally {
      clearTimeout(timeout);
    }
  }
}

export function countTokens(resp: { prompt_eval_count?: number; eval_count?: number }): {
  in: number;
  out: number;
} {
  return { in: resp.prompt_eval_count ?? 0, out: resp.eval_count ?? 0 };
}

// Test seams — export retry internals so a fetch-mocked test can verify the
// full attempt ladder without waiting real backoff.
export const __retryInternals = {
  RETRY_MAX_ATTEMPTS,
  RETRY_BASE_DELAYS_MS,
  backoffDelayMs,
  isTransient,
  TransientHttpError,
};
