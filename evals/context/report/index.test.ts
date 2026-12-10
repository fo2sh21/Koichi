import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, resolveSources } from "./index.ts";

const dir = mkdtempSync(join(tmpdir(), "a5-report-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("parseArgs", () => {
  test("reads sources and flags", () => {
    expect(parseArgs(["x.jsonl", "--arms", "nofold,fold", "--seed", "4", "--resamples", "500"])).toEqual({ sources: ["x.jsonl"], opts: { arms: ["nofold", "fold"], seed: 4, resamples: 500 } });
  });

  test("needs a source and flag values", () => {
    expect(() => parseArgs(["--arms", "a,b"])).toThrow("usage");
    expect(() => parseArgs(["x.jsonl", "--arms"])).toThrow("--arms needs a value");
  });
});

describe("resolveSources", () => {
  test("a folder with results.jsonl uses only that file", () => {
    const d = join(dir, "rules");
    mkdirSync(d);
    writeFileSync(join(d, "results.jsonl"), "");
    writeFileSync(join(d, "results-p-before.jsonl"), "");
    expect(resolveSources(d)).toEqual([join(d, "results.jsonl")]);
  });

  test("a folder without it uses every .jsonl in name order; files pass through", () => {
    const d = join(dir, "replay");
    mkdirSync(d);
    writeFileSync(join(d, "b.jsonl"), "");
    writeFileSync(join(d, "a.jsonl"), "");
    writeFileSync(join(d, "notes.txt"), "");
    writeFileSync(join(dir, "x.jsonl"), "");
    expect(resolveSources(`${d},${join(dir, "x.jsonl")}`)).toEqual([join(d, "a.jsonl"), join(d, "b.jsonl"), join(dir, "x.jsonl")]);
  });
});
