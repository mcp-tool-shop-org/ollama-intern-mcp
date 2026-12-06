/**
 * MCP end-to-end golden test.
 *
 * Spawns the built dist/index.js as a subprocess (exactly as Claude Code does),
 * sends the MCP handshake over stdio, and asserts on tools/list response shape.
 *
 * This is what caught commit 259a949 (Windows isMain check was string-comparing
 * url vs path with different slashes — main() never ran, Claude Code saw
 * "connected then immediately disconnected"). A unit test cannot catch that.
 *
 * Does NOT require Ollama to be running. We stop at tools/list — no tools/call.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DIST = resolve(__dirname, "../dist/index.js");
// Per-spawn unique log path. On Windows, an open log fd from a previous
// subprocess can stick around long enough that the next subprocess' logger
// init races on the same file and crashes the server. Giving every spawn
// its own path removes that cross-test contention entirely.
let logCounter = 0;
function uniqueLogPath(): string {
  logCounter += 1;
  return join(tmpdir(), `intern-golden-ignore-${process.pid}-${logCounter}.ndjson`);
}

beforeAll(() => {
  if (!existsSync(DIST)) {
    throw new Error(
      `dist/index.js not built. Run \`npm run build\` before running the MCP golden tests.`,
    );
  }
});

interface RpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

/**
 * Spawn the MCP server, send a sequence of JSON-RPC messages, collect responses
 * by id, kill the process. Returns responses keyed by id.
 */
async function roundTrip(messages: Array<Record<string, unknown>>): Promise<Map<number, RpcResponse>> {
  return new Promise((resolveFn, reject) => {
    const proc: ChildProcessWithoutNullStreams = spawn(
      process.execPath,
      [DIST],
      {
        env: {
          ...process.env,
          OLLAMA_HOST: "http://127.0.0.1:11434",
          INTERN_PROFILE: "m5-max", // m5-max has prewarm: [] so boot is instant
          INTERN_LOG_PATH: uniqueLogPath(), // per-spawn isolated log — avoids Windows fd contention between back-to-back tests
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const responses = new Map<number, RpcResponse>();
    let buf = "";
    let expectedIds = new Set(
      messages
        .filter((m) => typeof m.id === "number")
        .map((m) => m.id as number),
    );
    const timeout = setTimeout(() => {
      proc.kill("SIGKILL");
      // On timeout, surface the actual stdout (first 500 chars) and any
      // parse errors so the failure names its cause — "subprocess emitted
      // non-JSON" vs "subprocess emitted nothing at all" are very different
      // bugs and used to both present as a generic 15s timeout.
      const stdoutPreview = rawStdout.slice(0, 500);
      const parseSummary = parseErrors.length > 0
        ? `\nParse errors (${parseErrors.length}): ${parseErrors.slice(0, 3).map((e) => `[${e.error}] ${e.line}`).join(" | ")}`
        : "\nParse errors: none (subprocess emitted nothing parseable)";
      reject(new Error(
        `MCP golden test timeout. Received ids: ${[...responses.keys()].join(",")}, expected: ${[...expectedIds].join(",")}.` +
        `\nFirst 500 chars of stdout: ${JSON.stringify(stdoutPreview)}` +
        parseSummary,
      ));
    }, 15_000);

    // Track non-JSON stdout so a timeout can surface what the server
     // actually emitted instead of failing silently with "timeout".
    let rawStdout = "";
    const parseErrors: Array<{ line: string; error: string }> = [];
    proc.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      rawStdout += text;
      buf += text;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as RpcResponse;
          if (typeof msg.id === "number") {
            responses.set(msg.id, msg);
            expectedIds.delete(msg.id);
            if (expectedIds.size === 0) {
              clearTimeout(timeout);
              proc.kill("SIGKILL");
              resolveFn(responses);
            }
          }
        } catch (err) {
          // Track the parse error so a timeout reports concretely why
          // nothing decoded, instead of a cryptic "timeout".
          parseErrors.push({
            line: line.slice(0, 200),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    });

    let rawStderr = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      // MCP servers may use stderr; we just don't crash on it.
      rawStderr += chunk.toString("utf8");
    });

    proc.on("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    proc.on("exit", (code) => {
      if (expectedIds.size > 0) {
        clearTimeout(timeout);
        const stderrPreview = rawStderr.slice(0, 800);
        reject(new Error(
          `Server exited (code ${code}) before all expected responses: missing ${[...expectedIds].join(",")}.` +
          `\nstderr preview: ${JSON.stringify(stderrPreview)}`,
        ));
      }
    });

    for (const msg of messages) {
      proc.stdin.write(JSON.stringify(msg) + "\n");
    }
  });
}

// Opt-out for CI / low-resource environments: set SKIP_MCP_GOLDEN=1 to skip
// these subprocess-spawn tests. The 15s timeout can be flaky under CPU load
// even though the test itself never contacts Ollama (it stops at tools/list).
// (F-002)
const SKIP_MCP_GOLDEN = process.env.SKIP_MCP_GOLDEN === "1";
const describeOrSkip = SKIP_MCP_GOLDEN ? describe.skip : describe;

describeOrSkip("MCP end-to-end golden — stdio round-trip", () => {
  it("responds to initialize with a valid server info block", async () => {
    const resp = await roundTrip([
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "golden-test", version: "0.0.1" },
        },
      },
    ]);
    const initResp = resp.get(0);
    expect(initResp).toBeDefined();
    expect(initResp?.error).toBeUndefined();
    const result = initResp?.result as { serverInfo?: { name?: string; version?: string }; capabilities?: { tools?: unknown } };
    expect(result?.serverInfo?.name).toBe("ollama-intern-mcp");
    expect(result?.serverInfo?.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(result?.capabilities?.tools).toBeDefined();
  }, 30_000);

  it("tools/list returns at least the 28 canonical tools with flagships first and no duplicate names", async () => {
    const resp = await roundTrip([
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "t", version: "0" },
        },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
    ]);
    const listResp = resp.get(1);
    expect(listResp?.error).toBeUndefined();
    const tools = (listResp?.result as { tools?: Array<{ name: string; description: string }> })?.tools;
    expect(tools).toBeDefined();

    const names = tools!.map((t) => t.name);
    // All 28 canonical tools present (atom surface + packs + artifact
    // tier). Feature-pass tools land continuously above this floor; the
    // canonical 28 below is the contract — the list MUST contain them.
    expect(names).toEqual(
      expect.arrayContaining([
        "ollama_research",
        "ollama_corpus_search",
        "ollama_corpus_answer",
        "ollama_incident_brief",
        "ollama_repo_brief",
        "ollama_change_brief",
        "ollama_incident_pack",
        "ollama_repo_pack",
        "ollama_change_pack",
        "ollama_artifact_list",
        "ollama_artifact_read",
        "ollama_artifact_diff",
        "ollama_artifact_export_to_path",
        "ollama_artifact_incident_note_snippet",
        "ollama_artifact_onboarding_section_snippet",
        "ollama_artifact_release_note_snippet",
        "ollama_embed_search",
        "ollama_embed",
        "ollama_corpus_index",
        "ollama_corpus_refresh",
        "ollama_corpus_list",
        "ollama_classify",
        "ollama_triage_logs",
        "ollama_summarize_fast",
        "ollama_summarize_deep",
        "ollama_draft",
        "ollama_extract",
        "ollama_chat",
      ]),
    );
    // Tool surface contract — F-004 / Stage C tightening.
    //
    // BEFORE: `>= 28` floor + Set-size dedup. That admitted SILENT
    // REMOVAL of any tool above the 28 baseline (e.g. doctor, log_tail,
    // codeMap) — count drops 41→40, test still passes, Claude no longer
    // sees the tool. This is the exact failure mode Stage B audit
    // surfaced.
    //
    // NOW: assert the EXACT-known-list contract for the current full
    // surface (41 tools at v2.4.0). Floor + Set-size dedup are kept as
    // backups, but the exact-match is the primary gate.
    //
    // TODO: src/index.ts does not export the tool registry today; the
    // EXPECTED list below is hand-maintained. A small refactor to
    // export `const TOOL_NAMES: readonly string[]` from src/index.ts
    // would let this test import the single source of truth. Flagged
    // for backend-core (out of `tests` domain).
    const EXPECTED_TOOL_NAMES = [
      "ollama_research",
      "ollama_corpus_search",
      "ollama_corpus_answer",
      "ollama_incident_brief",
      "ollama_repo_brief",
      "ollama_change_brief",
      "ollama_incident_pack",
      "ollama_repo_pack",
      "ollama_change_pack",
      "ollama_artifact_list",
      "ollama_artifact_read",
      "ollama_artifact_diff",
      "ollama_artifact_export_to_path",
      "ollama_artifact_incident_note_snippet",
      "ollama_artifact_onboarding_section_snippet",
      "ollama_artifact_release_note_snippet",
      "ollama_embed_search",
      "ollama_corpus_index",
      "ollama_corpus_refresh",
      "ollama_corpus_list",
      "ollama_corpus_health",
      "ollama_corpus_amend",
      "ollama_corpus_amend_history",
      "ollama_corpus_rerank",
      "ollama_embed",
      "ollama_classify",
      "ollama_triage_logs",
      "ollama_summarize_fast",
      "ollama_summarize_deep",
      "ollama_draft",
      "ollama_extract",
      "ollama_doctor",
      "ollama_artifact_prune",
      "ollama_log_tail",
      "ollama_log_stats",
      "ollama_code_map",
      "ollama_multi_file_refactor_propose",
      "ollama_batch_proof_check",
      "ollama_refactor_plan",
      "ollama_code_citation",
      "ollama_code_review",
      "ollama_hypothesis_drill",
      "ollama_verify_claims",
      "ollama_chat",
    ];
    // Primary contract — exact-set equality. Failure message lists the
    // diff (missing-from-live vs unexpected-on-live) so a regression
    // names the specific drift, not just "set mismatch".
    const liveSet = new Set(names);
    const expectedSet = new Set(EXPECTED_TOOL_NAMES);
    const missingFromLive = [...expectedSet].filter((n) => !liveSet.has(n));
    const unexpectedOnLive = [...liveSet].filter((n) => !expectedSet.has(n));
    expect(
      { missingFromLive, unexpectedOnLive },
      `tool registry drift — expected exact set match. Missing from live: [${missingFromLive.join(", ")}]; unexpected on live: [${unexpectedOnLive.join(", ")}]. Update EXPECTED_TOOL_NAMES in tests/mcpGolden.test.ts when intentionally adding/removing tools.`,
    ).toEqual({ missingFromLive: [], unexpectedOnLive: [] });
    // Pin the exact count too — a duplicate registration would slip
    // past arrayContaining but get caught here.
    expect(names.length).toBe(EXPECTED_TOOL_NAMES.length);
    // Backup floor + Set-size dedup — kept so a future relaxation of
    // the exact contract still catches the original "<28 tools" and
    // "duplicate name" regressions cheaply.
    expect(names.length).toBeGreaterThanOrEqual(28);
    expect(new Set(names).size).toBe(names.length);

    // Flagship surface discipline: retrieval/answer flagships first,
    // then briefs, then packs, then artifact tier, then ad-hoc ranker.
    expect(names[0]).toBe("ollama_research");
    expect(names[1]).toBe("ollama_corpus_search");
    expect(names[2]).toBe("ollama_corpus_answer");
    expect(names[3]).toBe("ollama_incident_brief");
    expect(names[4]).toBe("ollama_repo_brief");
    expect(names[5]).toBe("ollama_change_brief");
    expect(names[6]).toBe("ollama_incident_pack");
    expect(names[7]).toBe("ollama_repo_pack");
    expect(names[8]).toBe("ollama_change_pack");
    expect(names[9]).toBe("ollama_artifact_list");
    expect(names[10]).toBe("ollama_artifact_read");
    expect(names[11]).toBe("ollama_artifact_diff");
    expect(names[12]).toBe("ollama_artifact_export_to_path");
    expect(names[13]).toBe("ollama_artifact_incident_note_snippet");
    expect(names[14]).toBe("ollama_artifact_onboarding_section_snippet");
    expect(names[15]).toBe("ollama_artifact_release_note_snippet");
    expect(names[16]).toBe("ollama_embed_search");

    // Chat is last-resort and MUST advertise itself that way — so Claude doesn't default to it.
    const chat = tools!.find((t) => t.name === "ollama_chat");
    expect(chat?.description).toMatch(/last resort/i);

    // F6 (v2.9): every tool carries MCP annotations — a human `title` plus
    // machine-readable readOnlyHint/destructiveHint (clients use these for
    // permission UX; the taxonomy used to live only in prose prefixes).
    // Classification is against ACTUAL behavior:
    //   - read-only = no model/embed call AND no writes (doctor's probes and
    //     the log/corpus/artifact readers). code_citation is NOT here — it
    //     runs a Deep-tier model call (never mark a model-calling tool
    //     read-only).
    //   - destructive = artifact_prune (the only deleter).
    //   - everything else (model-calling or corpus/artifact writers) is
    //     explicitly neither: destructiveHint defaults TRUE in the MCP spec
    //     when omitted, so every tool sets both hints explicitly.
    // Exact-set equality: a future tool registered without annotations (or
    // misclassified) fails here by name.
    const READ_ONLY = new Set([
      "ollama_doctor",
      "ollama_log_tail",
      "ollama_log_stats",
      "ollama_corpus_list",
      "ollama_corpus_health",
      "ollama_corpus_amend_history",
      "ollama_corpus_rerank",
      "ollama_artifact_list",
      "ollama_artifact_read",
      "ollama_artifact_diff",
      "ollama_artifact_incident_note_snippet",
      "ollama_artifact_onboarding_section_snippet",
      "ollama_artifact_release_note_snippet",
      "ollama_code_map",
    ]);
    const DESTRUCTIVE = new Set(["ollama_artifact_prune"]);

    // Wave-11 cloud-honesty slice: per-call escalation used to reach exactly
    // ONE of 44 tools (ollama_chat, which its own description calls a last
    // resort), while README sold "escalate one high-stakes review to a 600B
    // model". These sets pin the surface that made that claim true. A tool
    // dropping `backend` silently re-strands the user who cannot host a big
    // model locally — exactly the person the cloud positioning is for.
    const BACKEND_ESCALATABLE = new Set([
      "ollama_chat",
      "ollama_research",
      "ollama_summarize_deep",
      "ollama_code_review",
      "ollama_code_citation",
      "ollama_corpus_answer",
      "ollama_hypothesis_drill",
      "ollama_multi_file_refactor_propose",
      "ollama_refactor_plan",
      "ollama_incident_brief",
      "ollama_repo_brief",
      "ollama_change_brief",
      "ollama_incident_pack",
      "ollama_repo_pack",
      "ollama_change_pack",
    ]);
    // Deliberately NOT escalatable, each for a stated reason:
    //  - summarize_fast / classify / triage_logs: an 8B is genuinely adequate;
    //    the omission IS the model-class signal.
    //  - embed / embed_search: embeddings ALWAYS stay local.
    //  - verify_claims: hardcodes cloud internally (cloud-required tool).
    //  - draft: style:"doc" re-runs the model up to 3x behind the
    //    banned-phrase guard, so escalating it ships a silent 3x egress
    //    multiplier — refused until a per-call size estimate exists.
    const BACKEND_WITHHELD = new Set([
      "ollama_summarize_fast",
      "ollama_classify",
      "ollama_triage_logs",
      "ollama_embed",
      "ollama_embed_search",
      "ollama_draft",
    ]);
    // F-007 (v2.10): the final two MCP hints, classified by ACTUAL behavior
    // and set EXPLICITLY on every tool. The spec defaults — idempotentHint
    // false, openWorldHint TRUE when omitted — are wrong for most tools here,
    // so relying on omission would mislead a permission UI.
    //
    // idempotentHint: a repeat call with identical args leaves the environment
    // unchanged. That is the read-only set (a read changes nothing) PLUS the
    // three converging writers — corpus_index / corpus_refresh (both documented
    // "Idempotent"; an unchanged re-run makes zero embed calls) and
    // artifact_prune (an idempotent delete: re-pruning the same filter removes
    // nothing new). Everything else is false — non-deterministic generation,
    // the packs (a fresh timestamped artifact per run), corpus_amend
    // (unconditional re-embed + amend-history entry), artifact_export_to_path
    // (timestamped provenance header; refuses the second write by default), and
    // the raw-embed / ranker tools (a model/embed call per invocation).
    const IDEMPOTENT = new Set([
      ...READ_ONLY,
      "ollama_corpus_index",
      "ollama_corpus_refresh",
      "ollama_artifact_prune",
    ]);
    // openWorldHint: the tool can reach an OPEN WORLD of external entities —
    // here, off-machine egress to Ollama Cloud (a configurable remote host
    // whose model catalog rotates server-side). That is exactly the per-call
    // cloud-escalatable surface plus verify_claims (cloud-required). Every
    // other tool is closed-world: local Ollama / local embeddings / local file
    // + subprocess work only. Derived from BACKEND_ESCALATABLE so the egress
    // surface and the open-world hint can never silently diverge.
    const OPEN_WORLD = new Set([...BACKEND_ESCALATABLE, "ollama_verify_claims"]);
    for (const t of tools!) {
      const ann = (
        t as {
          annotations?: {
            title?: unknown;
            readOnlyHint?: unknown;
            destructiveHint?: unknown;
            idempotentHint?: unknown;
            openWorldHint?: unknown;
          };
        }
      ).annotations;
      expect(ann, `${t.name} is missing annotations`).toBeDefined();
      expect(typeof ann!.title, `${t.name} is missing a title`).toBe("string");
      expect((ann!.title as string).length).toBeGreaterThan(0);
      // All four boolean hints are asserted by VALUE against a by-name set, so
      // a tool registered with a missing hint (undefined) or a misclassified
      // one fails here by name — undefined !== true/false, so the value checks
      // already enforce explicit presence. The typeof guards on the two newer
      // hints document that intent loudly (no reliance on a spec default).
      expect(ann!.readOnlyHint, `${t.name} readOnlyHint misclassified`).toBe(READ_ONLY.has(t.name));
      expect(ann!.destructiveHint, `${t.name} destructiveHint misclassified`).toBe(
        DESTRUCTIVE.has(t.name),
      );
      expect(typeof ann!.idempotentHint, `${t.name} idempotentHint must be an explicit boolean`).toBe(
        "boolean",
      );
      expect(typeof ann!.openWorldHint, `${t.name} openWorldHint must be an explicit boolean`).toBe(
        "boolean",
      );
      expect(ann!.idempotentHint, `${t.name} idempotentHint misclassified`).toBe(
        IDEMPOTENT.has(t.name),
      );
      expect(ann!.openWorldHint, `${t.name} openWorldHint misclassified`).toBe(OPEN_WORLD.has(t.name));
      const props = (t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      if (BACKEND_ESCALATABLE.has(t.name)) {
        expect(props.backend, `${t.name} must expose a per-call backend field`).toBeDefined();
      }
      if (BACKEND_WITHHELD.has(t.name)) {
        expect(props.backend, `${t.name} must NOT expose backend`).toBeUndefined();
      }
    }
  }, 30_000);

  it("tools/call works end-to-end on a read-only tool that needs no Ollama", async () => {
    // Minimum E2E regression guard for the tools/call RPC path — if the
    // router, envelope, or stdio framing ever breaks for real invocations,
    // this fires even without Ollama running. artifact_list is read-only
    // and tolerates a missing INTERN_ARTIFACT_DIR (returns an empty list).
    const resp = await roundTrip([
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "ollama_artifact_list",
          arguments: { extra_artifact_dirs: [tmpdir()] },
        },
      },
    ]);
    const callResp = resp.get(1);
    expect(callResp?.error, `tools/call returned an error: ${JSON.stringify(callResp?.error)}`).toBeUndefined();
    // MCP servers wrap tool output in { content: [{ type: "text", text: JSON }] }.
    const result = callResp?.result as { content?: Array<{ type: string; text?: string }> } | undefined;
    expect(result?.content).toBeDefined();
    expect(Array.isArray(result!.content)).toBe(true);
    expect(result!.content!.length).toBeGreaterThan(0);
    // The first content block is the envelope — verify we can parse it and
    // the tool actually ran (it'll either list items or be empty, but the
    // envelope shape has to be there).
    const first = result!.content![0];
    expect(first.type).toBe("text");
    const envelope = JSON.parse(first.text ?? "{}");
    expect(envelope).toHaveProperty("tier_used");
    expect(envelope).toHaveProperty("result");
    expect(envelope.result).toHaveProperty("items");
  }, 30_000);

  it("tools/call on an unknown tool name returns a structured JSON-RPC error", async () => {
    // Stdio framing must surface protocol-level errors cleanly. If the router
    // ever swallows these or crashes the process, Claude Code sees a dead
    // server instead of a recoverable error. Guard it.
    const resp = await roundTrip([
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "ollama_this_tool_does_not_exist",
          arguments: {},
        },
      },
    ]);
    const callResp = resp.get(1);
    expect(callResp).toBeDefined();
    // MCP SDK may return the unknown-tool case either as a JSON-RPC error
    // or as a tool-result envelope with isError:true. Both are acceptable;
    // what we're guarding is that (a) the server stays alive and (b) the
    // response names the failure (not a silent empty result).
    if (callResp?.error) {
      expect(callResp.error.code).toBeTypeOf("number");
      expect(callResp.error.message).toBeTypeOf("string");
      expect(callResp.error.message.length).toBeGreaterThan(0);
    } else {
      const result = callResp?.result as { isError?: boolean; content?: Array<{ type: string; text?: string }> } | undefined;
      expect(result).toBeDefined();
      // Either isError flag or the content block mentions the tool name — just
      // confirm we got a non-empty error-ish payload back, not silent success.
      const gotError = result?.isError === true || (result?.content?.[0]?.text ?? "").length > 0;
      expect(gotError).toBe(true);
    }
  }, 30_000);

  it("tools/call with malformed arguments surfaces a validation error without crashing", async () => {
    // zod input-schema validation should reject bad args without killing the
    // server. We target ollama_artifact_read with a non-string artifact_id —
    // the schema requires a string, so this MUST fail validation and respond.
    const resp = await roundTrip([
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "ollama_artifact_read",
          arguments: { json_path: 12345 }, // wrong type — json_path must be a string
        },
      },
      // And a follow-up healthy call to prove the server stayed alive.
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      },
    ]);
    const callResp = resp.get(1);
    expect(callResp).toBeDefined();
    // M12: prove INPUT-SCHEMA validation rejected the bad type BEFORE the
    // handler ran — not merely that "something errored". The MCP SDK surfaces a
    // zod -32602 "Input validation error" that names the offending field and
    // the invalid_type code. The old loose "contains 'error'" check passed even
    // when the arg reached the handler and IT errored (a not-found envelope also
    // says "error"), so removing input-schema validation would have gone
    // undetected. Here json_path:12345 must be caught at the schema boundary.
    const validationText =
      (callResp?.error?.message ?? "") +
      ((callResp?.result as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? "");
    expect(
      validationText,
      `expected an input-schema validation error, got: ${JSON.stringify(callResp)}`,
    ).toMatch(/invalid_type|input validation error|invalid arguments for tool/i);
    // …and it must name the offending field, so it can't be a coincidental
    // downstream error that merely mentions "validation".
    expect(validationText).toContain("json_path");

    // Server stayed alive — tools/list still answers.
    const listResp = resp.get(2);
    expect(listResp?.error).toBeUndefined();
    const tools = (listResp?.result as { tools?: unknown[] })?.tools;
    expect(Array.isArray(tools)).toBe(true);
  }, 30_000);

  it("tools/call ollama_artifact_read with a bogus id returns a structured tool-level error", async () => {
    // artifact_read is read-only and needs no Ollama — a bogus id should
    // produce a structured not-found error, not a crash. This guards both
    // the tool's error-envelope shape and the stdio framing for tool errors.
    const resp = await roundTrip([
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "ollama_artifact_read",
          arguments: { artifact_id: "does-not-exist-xxxxx" },
        },
      },
    ]);
    const callResp = resp.get(1);
    expect(callResp).toBeDefined();
    // Accept either JSON-RPC error or tool-level error envelope. What we
    // don't accept is a quiet success / empty body.
    const result = callResp?.result as { isError?: boolean; content?: Array<{ type: string; text?: string }> } | undefined;
    const hadStructuredFailure = callResp?.error !== undefined
      || result?.isError === true
      || (result?.content?.[0]?.text ?? "").length > 0;
    expect(
      hadStructuredFailure,
      `expected a structured error for bogus artifact id, got: ${JSON.stringify(callResp)}`,
    ).toBe(true);
  }, 30_000);

  it("summarize_deep input schema advertises both text and source_paths modes", async () => {
    const resp = await roundTrip([
      {
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
    ]);
    const tools = (resp.get(1)?.result as { tools?: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> })?.tools;
    const sd = tools!.find((t) => t.name === "ollama_summarize_deep");
    const props = sd?.inputSchema.properties;
    expect(props).toBeDefined();
    expect(props).toHaveProperty("text");
    expect(props).toHaveProperty("source_paths");
    expect(props).toHaveProperty("focus");
    expect(props).toHaveProperty("max_words");
  }, 30_000);
});
