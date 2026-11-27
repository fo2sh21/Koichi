import { describe, expect, test } from "bun:test";
import { renderOperatorContext, renderTaskContract } from "../src/context/prefix-sections.ts";

describe("prefix sections", () => {
  test("the task contract lists every constraint, tools sorted", () => {
    expect(
      renderTaskContract({
        tier: "plan",
        allowedTools: ["write_file", "read_file"],
        maxEffectClass: "file_write",
        allowOutsideRoot: false,
        maxLoopIterations: 40,
        maxToolsPerTurn: 16,
        maxSteps: 50,
        maxCostUsd: 1.5,
      }),
    ).toBe(
      "## Task contract\nTier: plan\nAllowed tools: read_file, write_file\nHighest effect class: file_write\nPaths outside the project root: reads: call the tool directly, the harness asks the user (no ask_user first); writes: refused\nLoop iterations at most: 40\nTool calls per turn at most: 16\nBudget: 50 tool steps, $1.50",
    );
  });

  test("no tools and no budget are stated, not omitted", () => {
    const out = renderTaskContract({
      tier: "direct",
      allowedTools: [],
      maxEffectClass: "read",
      allowOutsideRoot: true,
      maxLoopIterations: 40,
      maxToolsPerTurn: 16,
    });
    expect(out.includes("Allowed tools: none")).toBe(true);
    expect(out.includes("Paths outside the project root: allowed")).toBe(true);
    expect(out.includes("Budget: none set")).toBe(true);
  });

  test("operator context is a labelled section", () => {
    expect(renderOperatorContext("use tabs")).toBe("## Operator instructions\nuse tabs");
  });
});
