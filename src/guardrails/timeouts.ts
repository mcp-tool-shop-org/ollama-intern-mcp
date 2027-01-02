/**
 * Timeout + fallback guardrail.
 *
 * Every tier has a hard timeout (see TIER_TIMEOUT_MS). When the timeout
 * fires, we log the timeout event, decide whether to fall back to a
 * cheaper tier, log the fallback decision, and re-run.
 *
 * Both events land in the NDJSON log. Later this is what proves the
 * system degraded correctly under pressure, not just that a call was slow.
 */

import { InternError } from "../errors.js";
import { TIER_FALLBACK, TIER_TIMEOUT_MS, type Tier } from "../tiers.js";
import type { Logger } from "../observability.js";
import { timestamp } from "../observability.js";
import { getRunContext } from "../runContext.js";

export interface RunWithTimeoutInput<T> {
  tool: string;
  tier: Tier;
  run: (tier: Tier, signal: AbortSignal) => Promise<T>;
  logger: Logger;
  /** If true, cascade through TIER_FALLBACK on timeout. Default true. */
  allowFallback?: boolean;
  /** Override timeouts per tier. Production leaves this undefined; tests inject short values. */
  timeoutOverrideMs?: Partial<Record<Tier, number>>;
  /**
   * Optional client-cancellation signal. Defaults to `getRunContext()?.signal`
   * (propagated from MCP `extra.signal` via AsyncLocalStorage).
   */
  signal?: AbortSignal;
  /**
   * Optional resolver so the terminal TIER_TIMEOUT error can include the
   * concrete model that actually timed out. Left undefined, the error
   * message falls back to just the tier — existing behavior is preserved.
   * Also used to enrich the timeout log event with the model field.
   */
  modelFor?: (tier: Tier) => string;
  /**
   * Optional active profile name. When set, emitted on timeout, fallback,
   * and TIER_TIMEOUT error hints so operators can diff timeouts across
   * profile changes.
   */
  profileName?: string;
}

export interface RunWithTimeoutResult<T> {
  value: T;
  actualTier: Tier;
  fallbackFrom?: Tier;
}

/**
 * Run `run(tier)` with the tier's timeout. On timeout:
 *   1. log a "timeout" event
 *   2. if TIER_FALLBACK[tier] exists and allowFallback, log a "fallback" event and retry
 *   3. if no fallback or fallback also times out, throw TIER_TIMEOUT
 *
 * If the client cancels (via `input.signal` or ALS `getRunContext()?.signal`),
 * abort immediately without logging a spurious tier timeout or falling back.
 */
export async function runWithTimeoutAndFallback<T>(
  input: RunWithTimeoutInput<T>,
): Promise<RunWithTimeoutResult<T>> {
  const allowFallback = input.allowFallback ?? true;
  const clientSignal = input.signal ?? getRunContext()?.signal;
  return attempt(input.tier, undefined);

  async function attempt(tier: Tier, fallbackFrom: Tier | undefined): Promise<RunWithTimeoutResult<T>> {
    if (clientSignal?.aborted) {
      throw new InternError(
        "OLLAMA_TIMEOUT",
        `Tool ${input.tool} cancelled by client.`,
        "The MCP client aborted the request; re-issue the tool call if you still need the result, or increase the client's request timeout.",
        true,
      );
    }
    const controller = new AbortController();
    const timeoutMs = input.timeoutOverrideMs?.[tier] ?? TIER_TIMEOUT_MS[tier];
    const startedAt = Date.now();
    let timedOut = false;
    let cancelledByClient = false;
    const onClientAbort = () => {
      cancelledByClient = true;
      controller.abort(clientSignal?.reason);
    };
    clientSignal?.addEventListener("abort", onClientAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    try {
      const value = await input.run(tier, controller.signal);
      return { value, actualTier: tier, ...(fallbackFrom ? { fallbackFrom } : {}) };
    } catch (err) {
      if (cancelledByClient || clientSignal?.aborted) {
        throw new InternError(
          "OLLAMA_TIMEOUT",
          `Tool ${input.tool} cancelled by client.`,
          "The MCP client aborted the request; re-issue the tool call if you still need the result, or increase the client's request timeout.",
          true,
        );
      }
      if (!timedOut) throw err;
      const model = input.modelFor ? input.modelFor(tier) : undefined;
      await input.logger.log({
        kind: "timeout",
        ts: timestamp(),
        tool: input.tool,
        tier,
        timeout_ms: timeoutMs,
        ...(model ? { model } : {}),
        ...(input.profileName ? { profile_name: input.profileName } : {}),
      });
      const next = allowFallback ? TIER_FALLBACK[tier] : null;
      if (!next) {
        // Include model (if available), elapsed, budget, and whether a
        // fallback was even attempted. "timeout" alone is useless for
        // debugging — a human reading the error should be able to tell
        // whether this was a cold-load issue, a true runaway call, or a
        // cascade that ran out of runway.
        const elapsedMs = Date.now() - startedAt;
        const fallbackAttempted = fallbackFrom !== undefined;
        const parts = [
          `Tool ${input.tool} timed out on tier ${tier}`,
          model ? `model=${model}` : null,
          `elapsed=${elapsedMs}ms`,
          `budget=${timeoutMs}ms`,
          `fallback_attempted=${fallbackAttempted}`,
          allowFallback ? "no cheaper tier available" : "fallback disabled",
        ].filter(Boolean);
        // Joined with " · ", not " ": run together, the prose head and the
        // key=value tail read as one unscannable sentence, which is exactly
        // what the comment above says this message exists to avoid.
        //
        // The hint leads with something the operator can actually DO. It
        // used to lead with "increase the tier's timeout (switch
        // INTERN_PROFILE)" — not a lever that exists. loadProfile returns
        // the base profile's timeouts verbatim, and the only timeout env
        // vars in the tree are the cloud ones (INTERN_CLOUD_TIMEOUT_*_MS).
        // The default profile (dev-rtx5080) also already carries the LARGER
        // Instant budget, so "switch profiles for more time" had no valid
        // target for most operators, and switching swaps the whole model
        // ladder rather than a budget. The profile note stays, demoted to
        // a statement of fact.
        throw new InternError(
          "TIER_TIMEOUT",
          parts.join(" · "),
          `Reduce the input size (fewer/shorter source_paths, a smaller max_tokens), or make sure the model is resident before the call — a cold load can eat the entire budget ('ollama ps' / check /api/ps). Local tier budgets are fixed by the profile: INTERN_PROFILE selects a whole model ladder AND its budgets (dev profiles run Instant at 15s, m5-max at 5s); there is no per-tier timeout env override for local tiers. Fallback target ${TIER_FALLBACK[tier] ?? "(none — terminal tier)"} ${fallbackFrom ? "was exhausted." : "was not used."}`,
          true,
        );
      }
      await input.logger.log({
        kind: "fallback",
        ts: timestamp(),
        tool: input.tool,
        from: tier,
        to: next,
        reason: `timeout after ${timeoutMs}ms`,
        ...(input.profileName ? { profile_name: input.profileName } : {}),
      });
      return attempt(next, fallbackFrom ?? tier);
    } finally {
      clearTimeout(timer);
      clientSignal?.removeEventListener("abort", onClientAbort);
    }
  }
}
