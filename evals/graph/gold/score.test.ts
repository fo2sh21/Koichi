import { describe, expect, test } from "bun:test";
import { recallAt, scoreDefs, scoreRefs } from "./score.ts";
import type { GoldDef, GoldRef } from "./types.ts";

function def(file: string, name: string, kind: string, line: number, extra?: Partial<GoldDef>): GoldDef {
  return { file, name, kind, line, endLine: line, local: false, ...extra };
}

function ref(file: string, line: number): GoldRef {
  return { file, line, col: 1 };
}

describe("scoreDefs", () => {
  test("empty gold and predictions score 1", () => {
    const s = scoreDefs([], []);
    expect(s.recall).toBe(1);
    expect(s.precision).toBe(1);
    expect(s.missed).toEqual([]);
    expect(s.extra).toEqual([]);
  });

  test("perfect match scores 1 with per-kind detail", () => {
    const g = [def("a.ts", "foo", "function", 1), def("a.ts", "Bar", "class", 5)];
    const s = scoreDefs(g, g);
    expect(s.recall).toBe(1);
    expect(s.precision).toBe(1);
    expect(s.kindMismatch).toBe(0);
    expect(s.perKind["function"]).toEqual({ recall: 1, precision: 1, gold: 1, predicted: 1 });
  });

  test("missed and extra lower recall and precision", () => {
    const g = [def("a.ts", "foo", "function", 1), def("a.ts", "Bar", "class", 5)];
    const p = [def("a.ts", "foo", "function", 1), def("b.ts", "nope", "function", 2)];
    const s = scoreDefs(p, g);
    expect(s.recall).toBe(0.5);
    expect(s.precision).toBe(0.5);
    expect(s.missed.map((d) => d.name)).toEqual(["Bar"]);
    expect(s.extra.map((d) => d.name)).toEqual(["nope"]);
  });

  test("kind mismatch still matches but is reported", () => {
    const s = scoreDefs([def("a.ts", "foo", "class", 1)], [def("a.ts", "foo", "function", 1)]);
    expect(s.recall).toBe(1);
    expect(s.precision).toBe(1);
    expect(s.kindMismatch).toBe(1);
    expect(s.perKind["function"]?.recall).toBe(1);
    expect(s.perKind["class"]?.precision).toBe(0);
  });

  test("local gold defs excluded unless includeLocal", () => {
    const g = [def("a.ts", "foo", "function", 1), def("a.ts", "x", "variable", 2, { local: true })];
    const s = scoreDefs([def("a.ts", "foo", "function", 1)], g);
    expect(s.recall).toBe(1);
    expect(s.missed).toEqual([]);
    const s2 = scoreDefs([def("a.ts", "foo", "function", 1)], g, { includeLocal: true });
    expect(s2.recall).toBe(0.5);
  });
});

describe("scoreRefs", () => {
  test("partial overlap", () => {
    const s = scoreRefs([ref("a.ts", 1), ref("b.ts", 2)], [ref("a.ts", 1), ref("a.ts", 3)]);
    expect(s.matched).toBe(1);
    expect(s.precision).toBe(0.5);
    expect(s.recall).toBe(0.5);
  });

  test("empty gold scores 1", () => {
    expect(scoreRefs([], []).recall).toBe(1);
  });
});

describe("recallAt", () => {
  test("top-k recall", () => {
    expect(recallAt(["a", "b", "c"], ["b", "c"], 2)).toBe(0.5);
    expect(recallAt(["a", "b", "c"], ["b", "c"], 3)).toBe(1);
  });

  test("empty gold scores 1", () => {
    expect(recallAt([], [], 5)).toBe(1);
  });
});
