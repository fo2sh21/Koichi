import { describe, expect, test } from "bun:test";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";

describe("codeGraph carryReads", () => {
  test("no key by default", () => {
    expect(effectiveCodeGraph(undefined, undefined)).not.toHaveProperty("carryReads");
  });

  test("true only when set and enabled", () => {
    const warnings: string[] = [];
    const parsed = parseCodeGraph("cfg", { carryReads: true }, warnings);
    expect(warnings).toEqual([]);
    expect(effectiveCodeGraph(parsed, undefined)).toMatchObject({ carryReads: true });
    expect(effectiveCodeGraph({ enabled: false, carryReads: true }, undefined)).not.toHaveProperty("carryReads");
    const off: string[] = [];
    expect(effectiveCodeGraph(parseCodeGraph("cfg", { carryReads: false }, off), undefined)).not.toHaveProperty("carryReads");
    expect(off).toEqual([]);
  });
});
