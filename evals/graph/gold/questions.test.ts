import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeQuestions } from "./questions.ts";
import type { GoldSet } from "./types.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");

function loadFixture(): GoldSet {
  return JSON.parse(readFileSync(join(ROOT, "evals/graph/fixtures/ts-small/gold.json"), "utf8")) as GoldSet;
}

test("questions are deterministic per seed and well-formed", () => {
  const set = loadFixture();
  const a = makeQuestions(set, 50, 1);
  const b = makeQuestions(set, 50, 1);
  expect(a).toEqual(b);
  expect(a.length).toBeGreaterThan(0);
  expect(a.length).toBeLessThanOrEqual(50);
  const ids = new Set(a.map((q) => q.id));
  expect(ids.size).toBe(a.length);
  const defs = new Map(set.defs.map((d) => [`${d.file}\n${d.name}\n${d.line}`, d]));
  for (const q of a) {
    expect(["where", "callers"]).toContain(q.kind);
    const d = defs.get(`${q.symbol.file}\n${q.symbol.name}\n${q.symbol.line}`);
    expect(d).toBeDefined();
    if (q.kind === "where") {
      expect(q.gold).toEqual({ file: q.symbol.file, line: q.symbol.line });
      expect(q.question).toContain(q.symbol.name);
    } else {
      const s = set.sampled.find((x) => x.def.file === q.symbol.file && x.def.name === q.symbol.name && x.def.line === q.symbol.line);
      expect(s).toBeDefined();
      expect(new Set(q.gold as string[])).toEqual(new Set((s?.refs ?? []).map((r) => r.file)));
    }
  }
  expect(makeQuestions(set, 5, 1).length).toBe(5);
});
