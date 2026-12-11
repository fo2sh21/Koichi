import { describe, expect, test } from "bun:test";
import { BREAK_POINT_MARGIN, breakPointCap, findBoundary } from "../src/context/break-points.ts";
import type { GovernorConfig } from "../src/context/governor.ts";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";

const row = (seq: number, kind: string, payload: unknown) => ({ seq, kind, payload: JSON.stringify(payload) });

describe("break point cap", () => {
  test("margin is ten percent", () => {
    expect(BREAK_POINT_MARGIN).toBe(0.1);
  });

  test("soon plus ten percent of the window", () => {
    const cfg: GovernorConfig = { effectiveWindow: 10000, reminderTokens: 2000, soonTokens: 4500, nowTokens: 8500 };
    expect(breakPointCap(cfg)).toBe(5500);
  });

  test("never reaches nowTokens", () => {
    const cfg: GovernorConfig = { effectiveWindow: 100000, reminderTokens: 2000, soonTokens: 80000, nowTokens: 85000 };
    const cap = breakPointCap(cfg)!;
    expect(cap).toBe(84999);
    expect(cap).toBeLessThan(85000);
  });

  test("undefined without a window", () => {
    expect(breakPointCap({ reminderTokens: 2000 })).toBeUndefined();
    expect(breakPointCap({ reminderTokens: 2000, soonTokens: 4500 })).toBeUndefined();
  });
});

describe("findBoundary", () => {
  test("a named checkpoint.created is a boundary", () => {
    expect(findBoundary([row(4, "checkpoint.created", { label: "node-step-2" })])).toEqual({ kind: "checkpoint.created", seq: 4 });
  });

  test("model-edit checkpoints are not boundaries", () => {
    for (const label of ["PRE_EXEC", "POST_EXEC", "POST_VERIFIER", "PRE_TURN", "EXTERNAL_USER_EDIT", "PRE_RESTORE_1"]) {
      expect(findBoundary([row(4, "checkpoint.created", { label })])).toBeNull();
    }
  });

  test("verifier.passed is a boundary", () => {
    expect(findBoundary([row(7, "verifier.passed", { ok: true })])).toEqual({ kind: "verifier.passed", seq: 7 });
  });

  test("a tool-free model.turn is a boundary", () => {
    expect(findBoundary([row(3, "model.turn", { proposalCount: 0 })])).toEqual({ kind: "model.turn", seq: 3 });
    expect(findBoundary([row(3, "model.turn", { proposalCount: 0, brokenCallCount: 0 })])).toEqual({ kind: "model.turn", seq: 3 });
  });

  test("a model.turn with proposals is not", () => {
    expect(findBoundary([row(3, "model.turn", { proposalCount: 2, brokenCallCount: 0 })])).toBeNull();
    expect(findBoundary([row(3, "model.turn", { proposalCount: 0, brokenCallCount: 1 })])).toBeNull();
  });

  test("a newly completed todo is a boundary", () => {
    const rows = [
      row(10, "tool.proposed", { tool: "todo", args: { items: [{ content: "a", status: "completed" }] } }),
      row(11, "tool.result", { tool: "todo", ok: true, output: { ok: true } }),
    ];
    expect(findBoundary(rows)).toEqual({ kind: "todo", seq: 11 });
  });

  test("a todo that re-sends an already-completed item is not", () => {
    const rows = [
      row(10, "tool.proposed", { tool: "todo", args: { items: [{ content: "a", status: "completed" }] } }),
      row(11, "tool.result", { tool: "todo", ok: true, output: { ok: true } }),
    ];
    const previousTodo = [{ content: "a", status: "completed" }];
    expect(findBoundary(rows, previousTodo)).toBeNull();
  });

  test("a later todo completing a new item is a boundary", () => {
    const rows = [
      row(10, "tool.proposed", { tool: "todo", args: { items: [{ content: "a", status: "completed" }] } }),
      row(11, "tool.result", { tool: "todo", ok: true, output: { ok: true } }),
      row(12, "tool.proposed", {
        tool: "todo",
        args: { items: [{ content: "a", status: "completed" }, { content: "b", status: "completed" }] },
      }),
      row(13, "tool.result", { tool: "todo", ok: true, output: { ok: true } }),
    ];
    expect(findBoundary(rows, [{ content: "a", status: "completed" }])).toEqual({ kind: "todo", seq: 13 });
  });

  test("a successful git commit is a boundary", () => {
    const rows = [
      row(20, "tool.proposed", { tool: "run_cmd", args: { command: "git commit -m wip" } }),
      row(21, "tool.result", { tool: "run_cmd", ok: true, output: { exitCode: 0, output: "[main abc] wip" } }),
    ];
    expect(findBoundary(rows)).toEqual({ kind: "run_cmd", seq: 21 });
  });

  test("a failed git commit is not", () => {
    const rows = [
      row(20, "tool.proposed", { tool: "run_cmd", args: { command: "git commit -m wip" } }),
      row(21, "tool.result", { tool: "run_cmd", ok: true, output: { exitCode: 1, output: "error" } }),
    ];
    expect(findBoundary(rows)).toBeNull();
  });

  test("a compound command ending in git commit is a boundary", () => {
    for (const command of ['git add -A && git commit -m "x"', "git add . ; git commit -m x", "git -C repo commit -m x"]) {
      const rows = [
        row(20, "tool.proposed", { tool: "run_cmd", args: { command } }),
        row(21, "tool.result", { tool: "run_cmd", ok: true, output: { exitCode: 0, output: "[main abc] wip" } }),
      ];
      expect(findBoundary(rows)).toEqual({ kind: "run_cmd", seq: 21 });
    }
  });

  test("a command that merely mentions git commit is not", () => {
    const rows = [
      row(20, "tool.proposed", { tool: "run_cmd", args: { command: "echo git commit" } }),
      row(21, "tool.result", { tool: "run_cmd", ok: true, output: { exitCode: 0, output: "git commit" } }),
    ];
    expect(findBoundary(rows)).toBeNull();
  });

  test("a non-commit command is not", () => {
    const rows = [
      row(20, "tool.proposed", { tool: "run_cmd", args: { command: "bun test" } }),
      row(21, "tool.result", { tool: "run_cmd", ok: true, output: { exitCode: 0, output: "5 pass" } }),
    ];
    expect(findBoundary(rows)).toBeNull();
  });

  test("returns the first boundary and ignores unrelated events", () => {
    const rows = [
      row(1, "tool.result", { tool: "read_file", ok: true, output: { content: "x" } }),
      row(2, "model.turn", { proposalCount: 3, brokenCallCount: 0 }),
      row(5, "verifier.passed", { ok: true }),
      row(9, "checkpoint.created", { label: "POST_EXEC" }),
    ];
    expect(findBoundary(rows)).toEqual({ kind: "verifier.passed", seq: 5 });
  });

  test("empty rows have no boundary", () => {
    expect(findBoundary([])).toBeNull();
  });
});

describe("breakPoints config", () => {
  test("effective object gains the key only when on", () => {
    expect(effectiveCodeGraph({ breakPoints: true }, undefined).breakPoints).toBe(true);
    expect("breakPoints" in effectiveCodeGraph({}, undefined)).toBe(false);
    expect("breakPoints" in effectiveCodeGraph({ breakPoints: false }, undefined)).toBe(false);
    expect("breakPoints" in effectiveCodeGraph(undefined, undefined)).toBe(false);
  });

  test("parses as a boolean field", () => {
    expect(parseCodeGraph("p", { breakPoints: true }, []).breakPoints).toBe(true);
  });
});
