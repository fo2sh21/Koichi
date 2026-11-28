import { describe, expect, test } from "bun:test";
import { openLog, startRun } from "../src/core/event-log.ts";
import { stubTurn } from "../src/providers/stub.ts";
import type { Provider } from "../src/providers/types.ts";
import type { Verdict } from "../src/gateway/chain-types.ts";
import { reviewerMayAnswer } from "../src/gateway/review/scope.ts";
import { buildReviewInput, callHashFor } from "../src/gateway/review/input.ts";
import { REVIEWER_MAX_INPUT_DEFAULT, REVIEWER_MAX_INPUT_MAX, REVIEWER_MAX_INPUT_MIN, REVIEWER_TIMEOUT_DEFAULT, REVIEWER_TIMEOUT_MAX, REVIEWER_TIMEOUT_MIN, parseReviewerText, resolveReviewerConfig, runReviewer } from "../src/gateway/review/index.ts";

const reviewVerdict = (): Verdict => ({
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
});

const textProvider = (text: string, usage = { inputTokens: 10, outputTokens: 5 }): Provider => ({
  id: "stub",
  capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
  async *send() {
    for (const e of stubTurn({ text, usage })) yield e;
  },
});

const baseInput = (db: ReturnType<typeof openLog>, provider: Provider, args: unknown = { command: "ls" }) => ({
  db, runId: "run-1", sessionId: "sess-1", provider, model: "stub/model",
  verdict: reviewVerdict(), tool: "run_cmd", args, todo: [], nodeId: "n1", proposalEventId: 7 as number | undefined,
});

describe("reviewerMayAnswer", () => {
  test("only allow/ask review verdicts outside policy_file and amendment", () => {
    const v = reviewVerdict();
    expect(reviewerMayAnswer(v)).toBe(true);
    expect(reviewerMayAnswer({ ...v, verdict: "deny" })).toBe(false);
    expect(reviewerMayAnswer({ ...v, verdict: "allow" })).toBe(false);
    expect(reviewerMayAnswer({ ...v, permission: { mode: "smart", category: "writeProject", value: "ask", source: "default" } })).toBe(false);
    expect(reviewerMayAnswer({ ...v, permission: undefined })).toBe(false);
    expect(reviewerMayAnswer({ ...v, askScope: "policy_file" })).toBe(false);
    expect(reviewerMayAnswer({ ...v, askScope: "amendment" })).toBe(false);
  });
});

describe("parseReviewerText", () => {
  test("accepts strict allow/ask JSON", () => {
    expect(parseReviewerText(`{"verdict":"allow","reason":"safe"}`)).toEqual({ ok: true, verdict: "allow", reason: "safe" });
    expect(parseReviewerText(`{"verdict":"ask","reason":"risky"}`)).toEqual({ ok: true, verdict: "ask", reason: "risky" });
  });
  test("rejects non-allow verdicts, empty/long reasons, newlines, markdown", () => {
    expect(parseReviewerText(`{"verdict":"deny","reason":"no"}`).ok).toBe(false);
    expect(parseReviewerText(`{"verdict":"allow","reason":""}`).ok).toBe(false);
    expect(parseReviewerText(`{"verdict":"allow","reason":"${"x".repeat(141)}"}`).ok).toBe(false);
    expect(parseReviewerText(`{"verdict":"allow","reason":"a\\nb"}`).ok).toBe(false);
    expect(parseReviewerText(`\`\`\`json\n{"verdict":"allow","reason":"safe"}\n\`\`\``).ok).toBe(true);
    expect(parseReviewerText(`ok \`\`\`json\n{"verdict":"allow","reason":"safe"}\n\`\`\``).ok).toBe(false);
    expect(parseReviewerText(`{"verdict":"allow","reason":"safe"} trailing`).ok).toBe(false);
    expect(parseReviewerText(`not json`).ok).toBe(false);
  });
});

describe("resolveReviewerConfig", () => {
  test("defaults and range validation", () => {
    expect(resolveReviewerConfig(undefined)).toEqual({});
    expect(resolveReviewerConfig({})).toEqual({});
    expect(resolveReviewerConfig({ timeoutMs: REVIEWER_TIMEOUT_MIN })).toEqual({ timeoutMs: REVIEWER_TIMEOUT_MIN });
    expect(() => resolveReviewerConfig({ timeoutMs: REVIEWER_TIMEOUT_MIN - 1 })).toThrow();
    expect(() => resolveReviewerConfig({ timeoutMs: REVIEWER_TIMEOUT_MAX + 1 })).toThrow();
    expect(resolveReviewerConfig({ maxInputChars: REVIEWER_MAX_INPUT_MIN })).toEqual({ maxInputChars: REVIEWER_MAX_INPUT_MIN });
    expect(() => resolveReviewerConfig({ maxInputChars: REVIEWER_MAX_INPUT_MAX + 1 })).toThrow();
    expect(() => resolveReviewerConfig({ model: "" })).toThrow();
    expect(resolveReviewerConfig({ model: "prov/model" })).toEqual({ model: "prov/model" });
    expect(REVIEWER_TIMEOUT_DEFAULT).toBe(20000);
    expect(REVIEWER_MAX_INPUT_DEFAULT).toBe(8000);
  });
});

describe("review input", () => {
  test("call hash is stable and session-scoped", () => {
    const base = { tool: "write_file", args: { path: "a" }, classification: "c", effectClass: "file_write", abs: "/x" };
    expect(callHashFor({ ...base, sessionId: "s1" })).toBe(callHashFor({ ...base, sessionId: "s1" }));
    expect(callHashFor({ ...base, sessionId: "s1" })).not.toBe(callHashFor({ ...base, sessionId: "s2" }));
  });
  test("compresses to caps and reports oversize for huge calls", () => {
    const db = openLog(":memory:");
    startRun(db, "r");
    const built = buildReviewInput({
      db, runId: "r", tool: "run_cmd", args: { command: "ls" },
      verdict: { ...reviewVerdict(), abs: undefined }, todo: [], maxInputChars: 8000,
    });
    if (!("oversize" in built)) {
      expect(built.fullText.length).toBeLessThanOrEqual(8000);
    }
    const huge = buildReviewInput({
      db, runId: "r", tool: "write_file", args: { path: "f", content: "x".repeat(9000) },
      verdict: reviewVerdict(), todo: [], maxInputChars: 8000,
    });
    expect("oversize" in huge).toBe(true);
  });
});

describe("runReviewer", () => {
  const setup = () => {
    const db = openLog(":memory:");
    startRun(db, "run-1");
    return db;
  };
  test("allow verdict approves as reviewer and caches the second call", async () => {
    const db = setup();
    let calls = 0;
    const provider: Provider = {
      id: "stub",
      capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
      async *send(req, signal) {
        calls++;
        void req;
        void signal;
        for (const e of stubTurn({ text: `{"verdict":"allow","reason":"read-only probe"}`, usage: { inputTokens: 10, outputTokens: 5 } })) yield e;
      },
    };
    const first = await runReviewer(baseInput(db, provider));
    expect(first.verdict).toBe("allow");
    expect(first.autoApprovedBy).toBe("reviewer");
    expect(first.reviewReason).toBe("read-only probe");
    const second = await runReviewer(baseInput(db, provider));
    expect(second.verdict).toBe("allow");
    expect(calls).toBe(1);
    const rows = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'approval.reviewed'").all("run-1") as { payload: string }[];
    expect(rows.length).toBe(2);
    expect((JSON.parse(rows[1]!.payload) as { cacheHit: boolean }).cacheHit).toBe(true);
  });
  test("ask verdict keeps the gate pause", async () => {
    const db = setup();
    const out = await runReviewer(baseInput(db, textProvider(`{"verdict":"ask","reason":"destructive"}`), { command: "rm -rf /" }));
    expect(out.verdict).toBe("ask");
    expect(out.autoApprovedBy).toBeUndefined();
    expect(out.reviewReason).toBe("destructive");
  });
  test("oversize input asks without calling the model", async () => {
    const db = setup();
    let called = 0;
    const counting: Provider = {
      id: "stub",
      capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
      async *send() {
        called++;
        for (const e of stubTurn({ text: `{"verdict":"allow","reason":"x"}` })) yield e;
      },
    };
    const out = await runReviewer(baseInput(db, counting, { path: "f", content: "x".repeat(9000) }));
    expect(out.verdict).toBe("ask");
    expect(out.reason).toBe("reviewer-oversize");
    expect(called).toBe(0);
  });
  test("unparseable model output asks reviewer-unparseable", async () => {
    const db = setup();
    const out = await runReviewer(baseInput(db, textProvider(`sure, go ahead`)));
    expect(out.verdict).toBe("ask");
    expect(out.reason).toBe("reviewer-unparseable");
  });
});
