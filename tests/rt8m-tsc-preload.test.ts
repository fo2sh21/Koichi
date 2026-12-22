import { expect, test } from "bun:test";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";

test("tsc is read-only only when nothing is preloaded and noEmit is on (#382)", () => {
  const ctx = { projectRoot: "/repo" };
  const writes = [
    "bun --preload ./x.ts x tsc --noEmit",
    "bun -r ./x.ts x tsc --noEmit",
    "bun --cwd sub x tsc --noEmit",
    "bun x tsc --noEmit false -p .",
    "bun x tsc --noEmit -outDir out",
    "bun x tsc --noEmit --generateCpuProfile p",
  ];
  const reads = ["bun x tsc --noEmit -p .", "bun --bun x tsc --noEmit", "bun x tsc --noEmit true"];
  expect(writes.filter((c) => classifyCommand(c, ctx).readOnly)).toEqual([]);
  expect(reads.filter((c) => !classifyCommand(c, ctx).readOnly)).toEqual([]);
});
