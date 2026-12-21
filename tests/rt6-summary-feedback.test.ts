import { describe, expect, test } from "bun:test";
import { summarize, type SummarySend } from "../src/context/summary.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";

const validSummary = () =>
  ["## Goal", "Goal s", "## Done", "done", "## Decisions", "keep defaults", "## Files touched", "src/a.ts", "## Failed attempts", "none", "## Open problems", "none", "## Next", "continue"].join("\n");

describe("rt6-summary-feedback", () => {
  test("a tool-calling summary retry keeps earlier 'too long' feedback", async () => {
    const items: TranscriptItem[] = [
      { kind: "user_text", text: "task" },
      { kind: "assistant", text: "work", reasoning: [], toolCalls: [] },
    ];
    const seen: string[] = [];
    const send: SummarySend = async (req, stage) => {
      const note = req.at(-1);
      if (note?.kind === "note") seen.push(`${stage}:${note.text}`);
      if (stage === "whole") return { text: validSummary() + "x".repeat(25_000), toolCalls: 0 };
      if (stage === "retry" && seen.filter((s) => s.startsWith("retry:")).length === 1) return { text: "", toolCalls: 1 };
      return { text: validSummary(), toolCalls: 0 };
    };
    await summarize(send, items);
    expect(seen[2]).toContain("too long");
  });
});
