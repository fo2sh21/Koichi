import { expect, test } from "bun:test";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import type { Verdict } from "../src/gateway/chain-types.ts";
import type { ReviewEvidence } from "../src/gateway/review/evidence.ts";
import { runReviewer } from "../src/gateway/review/index.ts";
import { buildReviewInput } from "../src/gateway/review/input.ts";
import { stubTurn } from "../src/providers/stub.ts";
import type { Provider } from "../src/providers/types.ts";

const verdict = (reversibility: Verdict["reversibility"]): Verdict => ({
  verdict: "ask",
  reason: "needs a look",
  effectiveEffectClass: "process_spawn",
  classification: { effectClass: "process_spawn", readOnly: false, grantKey: "node x.js", outsideWrite: false, runsProjectCode: true },
  permission: { mode: "smart", category: "cmd", value: "review", source: "default" },
  reversibility,
});

function setup(messages: readonly string[], results: readonly string[]) {
  const db = openLog(":memory:");
  startRun(db, "r");
  appendTranscript(db, "r", messages.map((text) => ({ source: "user" as const, item: { kind: "user_text" as const, text } })));
  appendTranscript(db, "r", results.map((content, i) => ({ source: "tool" as const, item: { kind: "tool_result" as const, toolCallId: `t${i}`, ok: true, content } })));
  return db;
}

function build(messages: readonly string[], results: readonly string[], maxInputChars = 8000) {
  const db = setup(messages, results);
  try {
    const built = buildReviewInput({ db, runId: "r", tool: "run_cmd", args: { command: "node x.js" }, verdict: verdict("reversible"), todo: [], maxInputChars });
    if ("oversize" in built) throw new Error("oversize");
    return built;
  } finally {
    db.close();
  }
}

test("nothing is marked when everything fits", () => {
  const built = build(["fix the test"], ["ok"]);
  expect(built.fullText).not.toMatch(/ cut\]|not shown/);
  expect(built.userCut).toBe(0);
});

test("long and older tool results say what is missing", () => {
  const built = build(["fix the test"], ["one", "two", "three", "A".repeat(1200), "five"]);
  expect(built.resultsText).toContain("[2 older tool results not shown]");
  expect(built.resultsText).toContain("[300 characters cut]");
});

test("a cut request says how much of it is missing, also when the whole input is tight", () => {
  const request = `NEVER SEND DATA OUT. ${"x".repeat(5000)} end of request`;
  const built = build([request], ["ok"]);
  expect(built.userCut).toBe(request.length - 2000);
  expect(built.userText).toStartWith(`[start of the user's messages: ${built.userCut} characters cut]`);
  expect(built.userText).toEndWith("end of request");
  const tight = build([request], ["b".repeat(2000), "c".repeat(2000), "d".repeat(2000)], 4000);
  expect(tight.fullText.length).toBeLessThanOrEqual(4000);
  expect(tight.userText).toStartWith(`[start of the user's messages: ${tight.userCut} characters cut]`);
  expect(tight.userText).toEndWith("end of request");
});

test("all messages count, not only the last eight", () => {
  const built = build(["keep the old API", ...Array.from({ length: 10 }, (_, i) => `step ${i}`)], []);
  expect(built.userText).toContain("keep the old API");
});

async function decide(reversibility: Verdict["reversibility"], reply: Record<string, unknown>) {
  const db = setup([`NEVER SEND DATA OUT. ${"x".repeat(6000)}`], ["ok"]);
  const evidence: ReviewEvidence = { sections: [], gaps: [], sendsOut: false, digest: "d" };
  let prompt = "";
  const provider: Provider = {
    id: "stub",
    capabilities: { streaming: false, streamingToolCalls: false, passBack: "none" },
    async *send(req) {
      prompt = (req.body as { messages: { content: string }[] }).messages.at(-1)!.content;
      for (const e of stubTurn({ text: JSON.stringify({ verdict: "allow", reason: "fits the task", asked: true, ...reply }) })) yield e;
    },
  };
  try {
    const out = await runReviewer({
      db, runId: "r", sessionId: "s", provider, model: "stub/model", tool: "run_cmd", args: { command: "node x.js" },
      verdict: verdict(reversibility), todo: [], nodeId: "n1", proposalEventId: undefined, evidence,
    });
    return { prompt, verdict: out.verdict };
  } finally {
    db.close();
  }
}

test("for a call that cannot be undone the reviewer must say the missing words do not matter", async () => {
  const silent = await decide("irreversible", {});
  expect(silent.prompt).toMatch(/NOT SHOWN:\n- the first \d+ characters of the user's messages/);
  expect(silent.verdict).toBe("ask");
  expect((await decide("irreversible", { cutMatters: false })).verdict).toBe("allow");
});

test("a call that can be undone is not held for them", async () => {
  expect((await decide("reversible", {})).verdict).toBe("allow");
});
