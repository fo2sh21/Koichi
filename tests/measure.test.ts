import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { appendTranscript, rewriteTranscript, type TranscriptEntry, type TranscriptItem } from "../src/core/transcript.ts";
import { estimateItemTokens, estimateTokens, measureContext, usageBaseline } from "../src/context/measure.ts";

type Db = ReturnType<typeof openLog>;

function setup(): Db {
  const db = openLog(":memory:");
  startRun(db, "r");
  return db;
}

const user: TranscriptEntry = { source: "user", item: { kind: "user_text", text: "fix it" } };
const assistant = (id: string): TranscriptEntry => ({
  source: "model",
  item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: "read_file", args: { path: "a.ts" } }] },
});
const result = (id: string): TranscriptEntry => ({ source: "tool", item: { kind: "tool_result", toolCallId: id, ok: true, content: "x".repeat(300) } });

function turn(db: Db, id: string, usage?: { inputTokens: number; outputTokens: number }): number {
  appendEvent(db, "r", "model.response", { nodeId: "n", ...(usage ? { usage } : {}) }, { actor: "kernel" });
  return appendTranscript(db, "r", [assistant(id)]).event.seq;
}

const liveAfter = (db: Db, seq: number) => projectedTranscript(db, "r").filter((r) => r.superseded_by === null && r.seq > seq).length;

describe("estimates", () => {
  test("count UTF-8 bytes, rounded up", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abc")).toBe(1);
    expect(estimateTokens("abcd")).toBe(2);
    expect(estimateTokens("é")).toBe(1);
    expect(estimateTokens("ééé")).toBe(2);
  });

  test("no baseline: prefix plus every item", () => {
    const items: TranscriptItem[] = [user.item, assistant("c1").item, result("c1").item];
    const expected = estimateTokens("prefix bytes") + items.reduce((n, i) => n + estimateItemTokens(i), 0);
    expect(measureContext({ prefixBytes: "prefix bytes", items })).toEqual({ tokens: expected, source: "estimate" });
  });

  test("a baseline adds only the items after it", () => {
    const items: TranscriptItem[] = [user.item, assistant("c1").item, result("c1").item, user.item];
    const tail = estimateItemTokens(result("c1").item) + estimateItemTokens(user.item);
    const m = measureContext({ prefixBytes: "p", items, baseline: { usage: { inputTokens: 1000, outputTokens: 200 }, itemsAfter: 2 } });
    expect(m).toEqual({ tokens: 1200 + tail, source: "usage" });
    expect(measureContext({ prefixBytes: "p", items, baseline: { usage: { inputTokens: 5, outputTokens: 1 }, itemsAfter: 0 } }).tokens).toBe(6);
    expect(() => measureContext({ prefixBytes: "p", items, baseline: { usage: { inputTokens: 1, outputTokens: 1 }, itemsAfter: 5 } })).toThrow(
      "itemsAfter out of range",
    );
  });
});

describe("usageBaseline", () => {
  test("summary responses are skipped", () => {
    const db = setup();
    appendTranscript(db, "r", [user]);
    const seq = turn(db, "c1", { inputTokens: 100, outputTokens: 10 });
    appendTranscript(db, "r", [result("c1")]);
    appendEvent(db, "r", "model.response", { nodeId: "n", usage: { inputTokens: 999, outputTokens: 99 }, purpose: "summary" }, { actor: "kernel" });
    expect(usageBaseline(db, "r")).toEqual({ usage: { inputTokens: 100, outputTokens: 10 }, afterSeq: seq });
    rewriteTranscript(db, "r", { kind: "fallback", reason: "provider switch", supersedes: [], entries: [] });
    expect(usageBaseline(db, "r")).toBeNull();
  });

  test("no model response gives null", () => {
    const db = setup();
    appendTranscript(db, "r", [user]);
    expect(usageBaseline(db, "r")).toBeNull();
  });

  test("points after the assistant append", () => {
    const db = setup();
    appendTranscript(db, "r", [user]);
    const seq = turn(db, "c1", { inputTokens: 900, outputTokens: 50 });
    appendTranscript(db, "r", [result("c1")]);
    const b = usageBaseline(db, "r");
    expect(b).toEqual({ usage: { inputTokens: 900, outputTokens: 50 }, afterSeq: seq });
    expect(liveAfter(db, b!.afterSeq)).toBe(1);
  });

  test("the newest response with usage wins", () => {
    const db = setup();
    appendTranscript(db, "r", [user]);
    turn(db, "c1", { inputTokens: 100, outputTokens: 10 });
    appendTranscript(db, "r", [result("c1")]);
    const seq = turn(db, "c2", { inputTokens: 400, outputTokens: 20 });
    expect(usageBaseline(db, "r")).toEqual({ usage: { inputTokens: 400, outputTokens: 20 }, afterSeq: seq });
  });

  test("a later response without usage falls back to the earlier one", () => {
    const db = setup();
    appendTranscript(db, "r", [user]);
    const seq = turn(db, "c1", { inputTokens: 100, outputTokens: 10 });
    appendTranscript(db, "r", [result("c1")]);
    turn(db, "c2");
    expect(usageBaseline(db, "r")).toEqual({ usage: { inputTokens: 100, outputTokens: 10 }, afterSeq: seq });
  });

  test("a rewrite after the response makes the baseline stale", () => {
    const db = setup();
    appendTranscript(db, "r", [user]);
    turn(db, "c1", { inputTokens: 100, outputTokens: 10 });
    rewriteTranscript(db, "r", { kind: "fallback", reason: "provider switch", supersedes: [], entries: [] });
    expect(usageBaseline(db, "r")).toBeNull();
  });
});
