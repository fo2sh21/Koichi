import { describe, expect, test } from "bun:test";
import type { TranscriptItem } from "../src/core/transcript.ts";
import { buildSourcePool, sourceCheck } from "../src/context/source-check.ts";

const items: TranscriptItem[] = [
  { kind: "user_text", text: "Fix the parser bug in src/parser.ts and run the tests." },
  { kind: "assistant", text: "I will inspect src/parser.ts first.", reasoning: [], toolCalls: [] },
];
const pool = buildSourcePool([], items);

describe("sourceCheck planned commands", () => {
  test("keeps a Next-section command the model has not run yet", () => {
    const summary = [
      "## Goal",
      "Fix the parser bug.",
      "## Done",
      "Inspected src/parser.ts.",
      "## Next",
      "1. Run `bun test tests/parser.test.ts` to verify the fix.",
      "2. Fix any failing assertion.",
    ].join("\n");
    const { text, dropped } = sourceCheck(summary, pool);
    expect(dropped).toEqual([]);
    expect(text).toContain("bun test tests/parser.test.ts");
    expect(text).toContain("2. Fix any failing assertion.");
  });

  test("keeps a placeholder command line", () => {
    const line = "- Run `bun test <path>` for each new test file.";
    const out = sourceCheck(["## Done", line].join("\n"), pool);
    expect(out.dropped).toEqual([]);
    expect(out.text).toContain("bun test <path>");
  });

  test("still drops a non-Next line claiming a command that never ran", () => {
    const line = "- Ran `npm run lint` and it passed.";
    const out = sourceCheck(["## Done", line].join("\n"), pool);
    expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([["command", "npm run lint"]]);
    expect(out.text).toBe("## Done");
  });

  test("still drops a Next-section line with an invented path", () => {
    const line = "1. Edit src/fake/ghost.ts later.";
    const out = sourceCheck(["## Next", line].join("\n"), pool);
    expect(out.dropped.map((d) => [d.kind, d.claim])).toEqual([["path", "src/fake/ghost.ts"]]);
    expect(out.text).toBe("## Next");
  });
});
