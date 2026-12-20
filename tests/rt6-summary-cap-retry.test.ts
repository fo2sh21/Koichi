import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import {
  SUMMARY_MAX_CHARS,
  summarize,
  summaryInstruction,
  summaryRequestItems,
  validateSummary,
  type SummarySend,
} from "../src/context/summary.ts";

function validBody(): string {
  return [
    "## Goal",
    "ship the thing",
    "## Done",
    "wrote code",
    "## Decisions",
    "chose simple",
    "## Files touched",
    "src/a.ts",
    "## Failed attempts",
    "none yet",
    "## Open problems",
    "none",
    "## Next",
    "test it",
  ].join("\n");
}

// Same shape as the failing run's summary responses: the model follows the
// instruction, writes a section-complete summary, and overshoots the cap by a
// few hundred characters. The real run produced 24339 and 27221 chars.
function longSummary(extraChars: number): string {
  const base = validBody();
  return `${base}\n${"x".repeat(Math.max(0, SUMMARY_MAX_CHARS + extraChars - base.length))}`;
}

const ITEMS: TranscriptItem[] = [
  { kind: "user_text", text: "do the long task" },
  { kind: "assistant", text: "part 1", reasoning: [], toolCalls: [] },
  { kind: "user_text", text: "continue" },
  { kind: "assistant", text: "part 2", reasoning: [], toolCalls: [] },
];

describe("summary compaction limit and retries (fmxw43gc192)", () => {
  test("the summary prompt states the character limit that rejects the reply", () => {
    const instruction = summaryInstruction();
    const over = longSummary(339);
    expect(over.length).toBeGreaterThan(SUMMARY_MAX_CHARS);
    expect(validateSummary(over)).toEqual({ ok: false, reason: "too long" });
    expect(instruction).toContain(String(SUMMARY_MAX_CHARS));
    expect(instruction.toLowerCase()).toContain("character");
  });

  test("retry carries failure feedback and a first_half tool call retries with noTools", async () => {
    const requests: { items: TranscriptItem[]; stage?: string; opts?: unknown }[] = [];
    let firstHalfCalls = 0;
    const send: SummarySend = async (items, stage, opts) => {
      requests.push({ items: [...items], stage, opts });
      if (stage === "whole") return { text: longSummary(339), toolCalls: 0 };
      if (stage === "retry") return { text: longSummary(3221), toolCalls: 0 };
      if (stage === "first_half") {
        firstHalfCalls += 1;
        if (firstHalfCalls === 1) {
          return { text: "Continuing — verifying Part 7 and gathering evidence.", toolCalls: 1 };
        }
        return { text: validBody(), toolCalls: 0 };
      }
      return { text: validBody(), toolCalls: 0 };
    };

    const out = await summarize(send, ITEMS);
    expect(out.text).toBe(validBody());
    expect(out.attempts).toEqual([
      { stage: "whole", ok: false, reason: "too long" },
      { stage: "retry", ok: false, reason: "too long" },
      { stage: "first_half", ok: false, reason: "called a tool" },
      { stage: "first_half", ok: true },
      { stage: "second_half", ok: true },
    ]);

    expect(requests).toHaveLength(5);
    expect(requests[0]!.stage).toBe("whole");
    expect(requests[1]!.stage).toBe("retry");
    const retryNote = requests[1]!.items.at(-1)!;
    expect(retryNote.kind).toBe("note");
    expect(retryNote.kind === "note" ? retryNote.text : "").toContain("too long");
    expect(JSON.stringify(requests[1]!.items)).not.toBe(JSON.stringify(requests[0]!.items));
    expect(requests[1]!.opts).toEqual(requests[0]!.opts);

    expect(requests[2]!.stage).toBe("first_half");
    expect((requests[2]!.opts as { noTools?: boolean } | undefined)?.noTools).toBeUndefined();
    expect(requests[3]!.stage).toBe("first_half");
    expect((requests[3]!.opts as { noTools?: boolean } | undefined)?.noTools).toBe(true);
    expect(requests[3]!.items.some((i) => i.kind === "prior_context")).toBe(true);
    const noToolsNote = requests[3]!.items.at(-1)!;
    expect(noToolsNote.kind === "note" ? noToolsNote.text : "").toContain("called a tool");

    expect(summaryRequestItems(ITEMS, undefined, "too long").at(-1)?.kind).toBe("note");
  });
});
