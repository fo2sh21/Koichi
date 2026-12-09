import { describe, expect, test } from "bun:test";
import { cmdFacts } from "../src/context/fold/cmd-facts.ts";
import { buildFoldCard, type FoldEvent } from "../src/context/fold/index-build.ts";
import { renderCard } from "../src/context/fold/render.ts";

const ev = (id: number, kind: string, payload: unknown): FoldEvent => ({ id, seq: id, kind, payload: JSON.stringify(payload) });

describe("fold card test counts and first error line", () => {
  test("a failing test command carries counts and its first error line", () => {
    const output = "bun test v1.2\n\ntests/a.test.ts:\n(pass) a > ok\n(fail) a > breaks\nerror: expect(received).toBe(expected)\n\n 3 pass\n 1 fail\nRan 4 tests";
    const card = buildFoldCard([
      ev(1, "tool.proposed", { tool: "run_cmd", args: { command: "bun test tests/a.test.ts" } }),
      ev(2, "tool.result", { tool: "run_cmd", proposalId: 1, output: { exitCode: 1, output } }),
    ]);
    expect(card.entries).toEqual([{ kind: "cmd", seq: 2, command: "bun test tests/a.test.ts", exitCode: 1, passed: 3, failed: 1, firstError: "(fail) a > breaks" }]);
    expect(renderCard(card, "1")).toContain("#2 cmd exit=1 bun test tests/a.test.ts tests 3 pass 1 fail | (fail) a > breaks");
  });

  test("a passing command keeps counts but no error line; plain output adds nothing", () => {
    expect(cmdFacts("12 passed, 0 failed", false)).toEqual({ passed: 12, failed: 0 });
    expect(cmdFacts("hello", false)).toEqual({});
    expect(cmdFacts("compiling\nsrc/x.ts(3,1): error TS2304: Cannot find name 'y'.", true)).toEqual({ firstError: "src/x.ts(3,1): error TS2304: Cannot find name 'y'." });
  });
});
