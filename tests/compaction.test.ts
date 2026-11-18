import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { projectedTranscript, rebuildRunProjections, verifyProjections } from "../src/core/projections.ts";
import {
  appendTranscript,
  pairToolResults,
  type TranscriptItem,
} from "../src/core/transcript.ts";
import { liveRows, maskTranscript, type LiveRow } from "../src/context/mask.ts";
import { compact, measureLive, planSummaryRewrite } from "../src/context/compaction.ts";
import { summaryItemText } from "../src/context/summary.ts";

type Db = ReturnType<typeof openLog>;
const opened: { db: Db; dir: string }[] = [];
afterAll(() => {
  for (const { db, dir } of opened) {
    try {
      db.close();
    } catch {}
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function setup(runId: string): Db {
  const dir = mkdtempSync(join(tmpdir(), `lma-compact-${process.pid}-${runId}-${Date.now()}-`));
  const db = openLog(join(dir, "log.db"));
  opened.push({ db, dir });
  startRun(db, runId);
  return db;
}

const big = (t: number | string) => `output ${t}\n${"x".repeat(3000)}`;

function sixTurns(db: Db, runId: string): void {
  appendTranscript(db, runId, [{ source: "user", item: { kind: "user_text", text: "fix it" } }]);
  for (let t = 1; t <= 6; t++) {
    const id = `c${t}`;
    appendTranscript(db, runId, [
      {
        source: "model",
        item: {
          kind: "assistant",
          text: "",
          reasoning: [],
          toolCalls: [{ id, idGenerated: false, name: "read_file", args: { path: `f${t}.txt` } }],
        },
      },
      { source: "tool", item: { kind: "tool_result", toolCallId: id, ok: true, content: big(t) } },
    ]);
  }
}

interface Call {
  items: TranscriptItem[];
  previous?: string;
}

function recorder(fixed: string): { calls: Call[]; fn: (items: readonly TranscriptItem[], previous?: string) => Promise<string> } {
  const calls: Call[] = [];
  return {
    calls,
    fn: async (items: readonly TranscriptItem[], previous?: string) => {
      calls.push({ items: [...items], previous });
      return fixed;
    },
  };
}

function checkClean(db: Db, runId: string): void {
  expect(verifyProjections(db, runId)).toEqual({ ok: true, diffs: [] });
  const before = liveRows(db, runId).map((r) => r.item);
  rebuildRunProjections(db, runId);
  expect(liveRows(db, runId).map((r) => r.item)).toEqual(before);
  expect(verifyProjections(db, runId)).toEqual({ ok: true, diffs: [] });
}

function rewritesOf(db: Db, runId: string): { kind: string; reason: string; sup: { seq: number; idx: number }[]; seq: number }[] {
  return readRun(db, runId)
    .filter((e) => e.kind === "transcript.rewrite")
    .map((e) => {
      const p = JSON.parse(e.payload) as { kind: string; reason: string; supersedes: { seq: number; idx: number }[] };
      return { kind: p.kind, reason: p.reason, sup: p.supersedes, seq: e.seq };
    });
}

const MASK = { keepTurns: 2, minChars: 500 };

describe("above target", () => {
  test("no steps, nothing logged, summarizer silent", async () => {
    const db = setup("above");
    sixTurns(db, "above");
    const before = measureLive(db, "above", "");
    const events = readRun(db, "above").length;
    const r = recorder("s1");
    const out = await compact(db, "above", { prefixBytes: "", target: before + 1000, mask: MASK, summarize: r.fn });
    expect(out.steps).toEqual([]);
    expect(out.tokens).toBe(before);
    expect(out.underTarget).toBe(true);
    expect(r.calls).toHaveLength(0);
    expect(readRun(db, "above")).toHaveLength(events);
    expect(rewritesOf(db, "above")).toHaveLength(0);
    checkClean(db, "above");
  });
});

describe("mask alone meets target", () => {
  test("one mask step, summarizer silent, under target", async () => {
    const probe = setup("maskprobe");
    sixTurns(probe, "maskprobe");
    maskTranscript(probe, "maskprobe", MASK);
    const masked = measureLive(probe, "maskprobe", "");
    const db = setup("maskonly");
    sixTurns(db, "maskonly");
    const full = measureLive(db, "maskonly", "");
    expect(masked).toBeLessThan(full);
    const r = recorder("unused");
    const out = await compact(db, "maskonly", { prefixBytes: "", target: masked, mask: MASK, summarize: r.fn });
    expect(out.steps).toHaveLength(1);
    expect(out.steps[0]!.strategy).toBe("mask");
    expect(out.steps[0]!.tokensBefore).toBe(full);
    expect(out.steps[0]!.tokensAfter).toBe(masked);
    expect(out.underTarget).toBe(true);
    expect(out.tokens).toBe(masked);
    expect(r.calls).toHaveLength(0);
    const rw = rewritesOf(db, "maskonly");
    expect(rw).toHaveLength(1);
    expect(rw[0]!.kind).toBe("mask");
    expect(out.steps[0]!.seq).toBe(rw[0]!.seq);
    checkClean(db, "maskonly");
  });
});

describe("mask cannot meet target", () => {
  test("mask then summarize, user summary tail", async () => {
    const db = setup("both");
    sixTurns(db, "both");
    const full = measureLive(db, "both", "");
    const r = recorder("condensed work");
    const out = await compact(db, "both", { prefixBytes: "", target: 1, mask: MASK, summarize: r.fn });
    expect(out.steps.map((s) => s.strategy)).toEqual(["mask", "summarize"]);
    expect(out.steps[0]!.tokensBefore).toBe(full);
    expect(out.steps[1]!.tokensBefore).toBe(out.steps[0]!.tokensAfter);
    expect(out.steps[1]!.tokensAfter).toBe(out.tokens);
    const items = liveRows(db, "both").map((x) => x.item);
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({ kind: "user_text", text: "fix it" });
    expect(items[1]).toEqual({ kind: "summary", text: "condensed work" });
    const pairing = pairToolResults(items);
    expect(pairing.synthesized).toEqual([]);
    expect(pairing.droppedOrphans).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.items[0]).toEqual({ kind: "user_text", text: "fix it" });
    expect(r.calls[0]!.items.length).toBeGreaterThan(2);
    expect(r.calls[0]!.previous).toBeUndefined();
    const rw = rewritesOf(db, "both");
    expect(rw.map((x) => x.kind)).toEqual(["mask", "compaction"]);
    const comp = rw[1]!;
    const seqs = comp.sup.map((s) => s.seq);
    const lo = Math.min(...seqs);
    const hi = Math.max(...seqs);
    expect(comp.reason).toBe(`summarized events ${lo}\u2013${hi}`);
    expect(out.steps[1]!.seq).toBe(comp.seq);
    checkClean(db, "both");
  });
});

describe("keepTail growth", () => {
  test("keepTail 1 with trailing tool result keeps the call too", async () => {
    const db = setup("tail");
    sixTurns(db, "tail");
    const r = recorder("tail summary");
    const out = await compact(db, "tail", { prefixBytes: "", target: 1, mask: MASK, summarize: r.fn, keepTail: 1 });
    expect(out.steps.map((s) => s.strategy)).toEqual(["mask", "summarize"]);
    const items = liveRows(db, "tail").map((x) => x.item);
    expect(items).toHaveLength(4);
    expect(items[0]).toEqual({ kind: "user_text", text: "fix it" });
    expect(items[1]).toEqual({ kind: "summary", text: "tail summary" });
    expect(items[2]!.kind).toBe("assistant");
    expect(items[3]!.kind).toBe("tool_result");
    const call = items[2] as { kind: "assistant"; toolCalls: { id: string }[] };
    const res = items[3] as { kind: "tool_result"; toolCallId: string };
    expect(res.toolCallId).toBe(call.toolCalls[0]!.id);
    expect(res.toolCallId).toBe("c6");
    const sent = r.calls[0]!.items.flatMap((i) => (i.kind === "tool_result" ? [i.toolCallId] : []));
    expect(sent).not.toContain("c6");
    expect(sent).toContain("c5");
    const pairing = pairToolResults(items);
    expect(pairing.synthesized).toEqual([]);
    expect(pairing.droppedOrphans).toBe(0);
    checkClean(db, "tail");
  });
});

describe("second compaction", () => {
  test("previous summary passed through, old summary superseded", async () => {
    const db = setup("twice");
    sixTurns(db, "twice");
    const first = recorder("first summary");
    await compact(db, "twice", { prefixBytes: "", target: 1, mask: MASK, summarize: first.fn });
    const firstRows = liveRows(db, "twice");
    const firstSeq = firstRows.find((x) => x.item.kind === "summary")!.seq;
    appendTranscript(db, "twice", [
      {
        source: "model",
        item: {
          kind: "assistant",
          text: "",
          reasoning: [],
          toolCalls: [{ id: "n1", idGenerated: false, name: "read_file", args: { path: "n1.txt" } }],
        },
      },
      { source: "tool", item: { kind: "tool_result", toolCallId: "n1", ok: true, content: big("new") } },
    ]);
    const second = recorder("second summary");
    const out = await compact(db, "twice", { prefixBytes: "", target: 1, mask: MASK, summarize: second.fn });
    expect(out.steps.map((s) => s.strategy)).toEqual(["summarize"]);
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]!.previous).toBe("first summary");
    const items = liveRows(db, "twice").map((x) => x.item);
    const summaries = items.filter((i) => i.kind === "summary");
    expect(summaries).toEqual([{ kind: "summary", text: "second summary" }]);
    const rows = projectedTranscript(db, "twice").filter((x) => x.seq === firstSeq);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((x) => x.superseded_by !== null)).toBe(true);
    checkClean(db, "twice");
  });
});

describe("throwing summarizer", () => {
  test("error propagates, mask stays, no compaction rewrite", async () => {
    const db = setup("throw");
    sixTurns(db, "throw");
    const events = readRun(db, "throw").length;
    let seen: unknown;
    try {
      await compact(db, "throw", {
        prefixBytes: "",
        target: 1,
        mask: MASK,
        summarize: async () => {
          throw new Error("boom");
        },
      });
    } catch (e) {
      seen = e;
    }
    expect((seen as Error).message).toBe("boom");
    expect(readRun(db, "throw").length).toBe(events + 1);
    const rw = rewritesOf(db, "throw");
    expect(rw).toHaveLength(1);
    expect(rw[0]!.kind).toBe("mask");
    checkClean(db, "throw");
  });
});

describe("planSummaryRewrite", () => {
  test("no user row and nothing to supersede give null", () => {
    const noUser: LiveRow[] = [
      {
        seq: 0,
        idx: 0,
        source: "model",
        blobRef: "b0",
        item: { kind: "assistant", text: "", reasoning: [], toolCalls: [] },
      },
    ];
    expect(planSummaryRewrite(noUser, 0)).toBeNull();
    const onlyUser: LiveRow[] = [{ seq: 0, idx: 0, source: "user", blobRef: "b0", item: { kind: "user_text", text: "hi" } }];
    expect(planSummaryRewrite(onlyUser, 0)).toBeNull();
  });

  test("a tail that keeps everything after the user row gives null", () => {
    const rows: LiveRow[] = [
      { seq: 0, idx: 0, source: "user", blobRef: "b0", item: { kind: "user_text", text: "hi" } },
      { seq: 1, idx: 0, source: "model", blobRef: "b1", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [] } },
    ];
    expect(planSummaryRewrite(rows, 1)).toBeNull();
  });
});

describe("label", () => {
  test("summary text carries the replaced range", async () => {
    const db = setup("labelled");
    sixTurns(db, "labelled");
    const r = recorder("condensed work");
    const out = await compact(db, "labelled", { prefixBytes: "", target: 1, mask: MASK, summarize: r.fn, label: summaryItemText });
    expect(out.steps.map((s) => s.strategy)).toEqual(["mask", "summarize"]);
    const rw = rewritesOf(db, "labelled").find((x) => x.kind === "compaction")!;
    const m = rw.reason.match(/summarized events (\d+)–(\d+)/)!;
    const item = liveRows(db, "labelled").map((x) => x.item).find((i) => i.kind === "summary")!;
    expect(item).toEqual({ kind: "summary", text: `condensed work\n\n(This summary replaces events ${m[1]}–${m[2]} of the run log.)` });
    expect((item as { kind: "summary"; text: string }).text.endsWith(`(This summary replaces events ${m[1]}–${m[2]} of the run log.)`)).toBe(true);
    checkClean(db, "labelled");
  });
});
