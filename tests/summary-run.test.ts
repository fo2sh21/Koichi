import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { pairToolResults } from "../src/core/transcript.ts";
import {
  splitAtTurn,
  summarize,
  SummaryFailed,
  summaryRequestItems,
  type SummaryReply,
  type SummarySend,
} from "../src/context/summary.ts";

function body(tag: string): string {
  return [
    "## Goal",
    tag,
    "## Done",
    tag,
    "## Decisions",
    tag,
    "## Files touched",
    tag,
    "## Failed attempts",
    tag,
    "## Open problems",
    tag,
    "## Next",
    tag,
  ].join("\n");
}

function user(text: string): TranscriptItem {
  return { kind: "user_text", text };
}

function turn(id: string): [TranscriptItem, TranscriptItem] {
  return [
    {
      kind: "assistant",
      text: `call ${id}`,
      reasoning: [],
      toolCalls: [{ id, idGenerated: false, name: "read_file", args: { path: `${id}.txt` } }],
    },
    { kind: "tool_result", toolCallId: id, ok: true, content: `out ${id}` },
  ];
}

function scripted(replies: SummaryReply[]): { send: SummarySend; seen: TranscriptItem[][] } {
  const seen: TranscriptItem[][] = [];
  const queue = [...replies];
  const send: SummarySend = async (items) => {
    seen.push([...items]);
    const next = queue.shift();
    if (next === undefined) throw new Error("scripted send ran out of replies");
    return next;
  };
  return { send, seen };
}

const ok = (tag: string): SummaryReply => ({ text: body(tag), toolCalls: 0 });

describe("summarize", () => {
  test("success on the first try", async () => {
    const items: TranscriptItem[] = [user("do it")];
    const { send, seen } = scripted([ok("whole")]);
    const out = await summarize(send, items);
    expect(out.text).toBe(body("whole"));
    expect(out.attempts).toEqual([{ stage: "whole", ok: true }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual(summaryRequestItems(items));
  });

  test("an error, then success", async () => {
    const items: TranscriptItem[] = [user("do it")];
    const { send, seen } = scripted([{ text: "", toolCalls: 0, error: "boom" }, ok("retry")]);
    const out = await summarize(send, items);
    expect(out.text).toBe(body("retry"));
    expect(out.attempts).toEqual([
      { stage: "whole", ok: false, reason: "boom" },
      { stage: "retry", ok: true },
    ]);
    expect(seen).toHaveLength(2);
    expect(seen[1]).not.toEqual(seen[0]);
    const note = seen[1]!.at(-1)!;
    expect(note.kind).toBe("note");
    expect(note.kind === "note" ? note.text : "").toContain("boom");
  });

  test("tool call, invalid reply, then both halves succeed", async () => {
    const items: TranscriptItem[] = [user("start"), ...turn("c1"), ...turn("c2"), ...turn("c3")];
    const { send, seen } = scripted([
      { text: body("unused"), toolCalls: 1 },
      { text: "not a summary", toolCalls: 0 },
      { text: "not a summary", toolCalls: 0 },
      ok("first"),
      ok("second"),
    ]);
    const out = await summarize(send, items);
    expect(out.text).toBe(body("second"));
    expect(out.attempts).toEqual([
      { stage: "whole", ok: false, reason: "called a tool" },
      { stage: "whole", ok: false, reason: "missing section: Goal" },
      { stage: "retry", ok: false, reason: "missing section: Goal" },
      { stage: "first_half", ok: true },
      { stage: "second_half", ok: true },
    ]);
    expect(seen).toHaveLength(5);
    const last = seen[4]!;
    const note = last[last.length - 1]!;
    expect(note.kind).toBe("note");
    expect(note.kind === "note" ? note.text : "").toContain(body("first"));
  });

  test("a failed first half stops before the second", async () => {
    const items: TranscriptItem[] = [user("start"), ...turn("c1"), ...turn("c2"), ...turn("c3")];
    const { send, seen } = scripted([
      { text: "", toolCalls: 0, error: "e1" },
      { text: body("unused"), toolCalls: 2 },
      { text: "junk", toolCalls: 0 },
      { text: "junk", toolCalls: 0 },
    ]);
    const failed = (await summarize(send, items).catch((e: unknown) => e)) as SummaryFailed;
    expect(failed).toBeInstanceOf(SummaryFailed);
    expect(failed.message).toBe("summary failed after 4 attempts");
    expect(failed.attempts).toEqual([
      { stage: "whole", ok: false, reason: "e1" },
      { stage: "retry", ok: false, reason: "called a tool" },
      { stage: "retry", ok: false, reason: "missing section: Goal" },
      { stage: "first_half", ok: false, reason: "missing section: Goal" },
    ]);
    expect(seen).toHaveLength(4);
  });

  test("every stage fails, the second half last", async () => {
    const items: TranscriptItem[] = [user("start"), ...turn("c1"), ...turn("c2"), ...turn("c3")];
    const { send, seen } = scripted([
      { text: "", toolCalls: 0, error: "e1" },
      { text: "", toolCalls: 0, error: "e2" },
      { text: body("first"), toolCalls: 0 },
      { text: "", toolCalls: 0, error: "e4" },
    ]);
    const failed = (await summarize(send, items).catch((e: unknown) => e)) as SummaryFailed;
    expect(failed).toBeInstanceOf(SummaryFailed);
    expect(failed.message).toBe("summary failed after 4 attempts");
    expect(failed.attempts.map((a) => [a.stage, a.ok])).toEqual([
      ["whole", false],
      ["retry", false],
      ["first_half", true],
      ["second_half", false],
    ]);
    expect(seen).toHaveLength(4);
  });

  test("no split point fails after two attempts", async () => {
    const items: TranscriptItem[] = [user("only")];
    const { send } = scripted([
      { text: "", toolCalls: 0, error: "e1" },
      { text: "", toolCalls: 0, error: "e2" },
    ]);
    let caught: unknown;
    try {
      await summarize(send, items);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SummaryFailed);
    const failed = caught as SummaryFailed;
    expect(failed.message).toBe("summary failed after 2 attempts");
    expect(failed.attempts).toEqual([
      { stage: "whole", ok: false, reason: "e1" },
      { stage: "retry", ok: false, reason: "e2" },
    ]);
  });
});

describe("splitAtTurn", () => {
  test("user plus three turns splits at a middle turn with calls intact", () => {
    const items: TranscriptItem[] = [user("start"), ...turn("c1"), ...turn("c2"), ...turn("c3")];
    const split = splitAtTurn(items);
    expect(split).not.toBeNull();
    const [first, second] = split!;
    expect([3, 5]).toContain(first.length);
    expect(second[0]!.kind).toBe("assistant");
    for (const half of [first, second] as const) {
      const report = pairToolResults(half);
      expect(report.droppedOrphans).toBe(0);
      expect(report.synthesized).toEqual([]);
    }
  });

  test("returns null with no assistant past index 0", () => {
    expect(splitAtTurn([user("only")])).toBeNull();
    expect(splitAtTurn([{ kind: "assistant", text: "hi", reasoning: [], toolCalls: [] }])).toBeNull();
  });
});
