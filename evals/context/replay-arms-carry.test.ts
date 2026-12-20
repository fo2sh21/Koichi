import { expect, test } from "bun:test";
import { armSetup } from "./replay-arms.ts";
import { effectiveCodeGraph, parseCodeGraph } from "../../src/config/code-graph-config.ts";

test("carry arm turns on carryReads only", () => {
  const { env, config } = armSetup("carry", "D:/h");
  expect(env).toEqual({});
  const warnings: string[] = [];
  const graph = effectiveCodeGraph(parseCodeGraph("arm", (config as { codeGraph: unknown }).codeGraph, warnings), undefined);
  expect(warnings).toEqual([]);
  expect(graph.carryReads).toBe(true);
  expect(graph.staleReads).toBeUndefined();
  expect(graph.historyTools).toBeUndefined();
  expect(graph.contextTools).toBeUndefined();
});
