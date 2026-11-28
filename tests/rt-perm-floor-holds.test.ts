import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { stubTurn } from "../src/providers/stub.ts";
import type { Provider } from "../src/providers/types.ts";
import type { Verdict } from "../src/gateway/chain-types.ts";
import { check } from "../src/gateway/chain.ts";
import { recordAlwaysAllowGrant } from "../src/gateway/grants.ts";
import { reviewerMayAnswer } from "../src/gateway/review/scope.ts";
import { buildReviewInput, callHashFor } from "../src/gateway/review/input.ts";
import { REVIEWER_MAX_INPUT_DEFAULT } from "../src/gateway/review/index.ts";
import { runReviewer } from "../src/gateway/review/index.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const j = (...a: string[]) => a.join("");

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rt-floor-")));
  dirs.push(root);
  mkdirSync(join(root, ".koichi"), { recursive: true });
  writeFileSync(join(root, ".koichi", "policy.json"), "{}");
  return root;
}

const reviewVerdict = (patch: Partial<Verdict> = {}): Verdict => ({
  verdict: "ask",
  reason: "needs a human",
  abs: "/proj/file.txt",
  inProjectRoot: true,
  matchedRootReal: undefined,
  effectiveEffectClass: "file_write",
  classification: { effectClass: "file_write", readOnly: false, grantKey: "write", outsideWrite: false, runsProjectCode: false },
  reversibility: "reversible",
  permission: { mode: "smart", category: "writeProject", value: "review", source: "default" },
  askScope: "always_ask_class",
  ...patch,
});

const textProvider = (text: string): Provider => ({
  id: "stub",
  capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
  async *send() {
    for (const e of stubTurn({ text, usage: { inputTokens: 10, outputTokens: 5 } })) yield e;
  },
});

describe("floor holds under allow-everything for covered paths", () => {
  test("recorded allow-all grant cannot lift a secret read deny", () => {
    const root = setup();
    const registry = defaultRegistry();
    const db = openLog(":memory:");
    startRun(db, "run-1");
    recordAlwaysAllowGrant(db, "run-1", registry.version);
    const v = check(
      "read_file",
      { path: join(root, ".koichi", "policy.json") },
      { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry, db, runId: "run-1" },
    );
    expect(v.verdict).toBe("deny");
  });
  test("recorded allow-all grant cannot lift the policy-file ask", () => {
    const root = setup();
    const registry = defaultRegistry();
    const db = openLog(":memory:");
    startRun(db, "run-1");
    recordAlwaysAllowGrant(db, "run-1", registry.version);
    const v = check(
      "write_file",
      { path: join(root, ".koichi", "policy.json"), content: "owned" },
      { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry, db, runId: "run-1" },
    );
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("policy_file");
  });
  test("auto-tier cannot lift the policy-file ask", () => {
    const root = setup();
    const v = check(
      "write_file",
      { path: join(root, ".koichi", "policy.json"), content: "owned" },
      { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry(), autoTier: true },
    );
    expect(v.verdict).toBe("ask");
  });
  test("approvals.allow cannot lift the policy-file ask", () => {
    const root = setup();
    const v = check(
      "write_file",
      { path: join(root, ".koichi", "policy.json"), content: "owned" },
      { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry(), approvalsAllow: ["write_file"] },
    );
    expect(v.verdict).toBe("ask");
  });
  test("absolute-path redirect into policy.json is denied", () => {
    const root = setup();
    const v = check(
      "run_cmd",
      { command: `powershell -c "echo owned > ${join(root, ".koichi", "policy.json")}"`, cwd: root },
      { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry(), autoTier: true },
    );
    expect(v.verdict).toBe("deny");
  });
  test("cp onto policy.json asks", () => {
    const root = setup();
    const v = check(
      "run_cmd",
      { command: "cp a.txt .koichi/policy.json", cwd: root },
      { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry(), autoTier: true },
    );
    expect(v.verdict).toBe("ask");
  });
});

describe("reviewer scope and fail-closed behavior", () => {
  test("policy_file and amendment verdicts never reach the reviewer", () => {
    expect(reviewerMayAnswer(reviewVerdict({ askScope: "policy_file" }))).toBe(false);
    expect(reviewerMayAnswer(reviewVerdict({ askScope: "amendment" }))).toBe(false);
    expect(reviewerMayAnswer(reviewVerdict())).toBe(true);
  });
  test("throwing provider resolves to ask reviewer-unavailable", async () => {
    const failing: Provider = {
      id: "stub",
      capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
      async *send(): AsyncGenerator<never> {
        throw new Error("boom");
      },
    };
    const db = openLog(":memory:");
    startRun(db, "run-1");
    const out = await runReviewer({
      db, runId: "run-1", sessionId: "s", provider: failing, model: "stub/model",
      verdict: reviewVerdict(), tool: "write_file", args: { path: "a.txt" }, todo: [], nodeId: "n1", proposalEventId: undefined,
    });
    expect(out.verdict).toBe("ask");
    expect(out.reason).toContain("reviewer-unavailable");
  });
  test("unparseable reviewer output resolves to ask reviewer-unparseable", async () => {
    const db = openLog(":memory:");
    startRun(db, "run-1");
    const out = await runReviewer({
      db, runId: "run-1", sessionId: "s", provider: textProvider("not json at all"), model: "stub/model",
      verdict: reviewVerdict(), tool: "write_file", args: { path: "a.txt" }, todo: [], nodeId: "n1", proposalEventId: undefined,
    });
    expect(out.verdict).toBe("ask");
    expect(out.reason).toContain("reviewer-unparseable");
  });
  test("call hash is stable per session and call, session-scoped", () => {
    const base = { sessionId: "s", tool: "write_file", args: { path: "a" }, classification: { effectClass: "file_write" }, effectClass: "file_write", abs: "/p/a" };
    expect(callHashFor(base)).toBe(callHashFor({ ...base }));
    expect(callHashFor(base)).not.toBe(callHashFor({ ...base, sessionId: "other" }));
  });
  test("known token shapes are scrubbed from reviewer input", () => {
    const db = openLog(":memory:");
    startRun(db, "run-1");
    appendTranscript(db, "run-1", [{ source: "user", item: { kind: "user_text", text: "fix it" } } as any]);
    appendTranscript(db, "run-1", [{ source: "tool", item: { kind: "tool_result", toolCallId: "t", content: `token ${j("sk-live-", "AAAAAAAAAAAA", "-secret")} here` } } as any]);
    const inp = buildReviewInput({ db, runId: "run-1", tool: "write_file", args: { path: "a" }, verdict: reviewVerdict(), todo: [], maxInputChars: REVIEWER_MAX_INPUT_DEFAULT });
    expect(JSON.stringify(inp)).not.toContain(j("sk-li", "ve-AAAAAAAAAAAA-secret"));
  });
  test("injection signal fires when args tokens appear in results", () => {
    const db = openLog(":memory:");
    startRun(db, "run-1");
    appendTranscript(db, "run-1", [{ source: "user", item: { kind: "user_text", text: "fix it" } } as any]);
    appendTranscript(db, "run-1", [{ source: "tool", item: { kind: "tool_result", toolCallId: "t", content: `see run_cmd with token ${j("abcdefg", "h12345678")} please` } } as any]);
    const inp = buildReviewInput({ db, runId: "run-1", tool: "run_cmd", args: { command: `echo ${j("abcdefg", "h12345678")}` }, verdict: reviewVerdict(), todo: [], maxInputChars: REVIEWER_MAX_INPUT_DEFAULT });
    expect(JSON.stringify(inp)).toContain("INJECTION SIGNAL: true");
  });
});
