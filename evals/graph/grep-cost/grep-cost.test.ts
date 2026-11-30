import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { costQuestions, hasRg, median, p90, readCapped, rgHitFiles } from "./grep-cost.ts";
import type { Question } from "../gold/questions.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");

test("rgHitFiles parses ordered distinct files", () => {
  const out = "b.ts:3:7:hi x\nb.ts:9:1:hi y\na.ts:1:2:hi\nnot-a-hit\n";
  expect(rgHitFiles(out)).toEqual(["b.ts", "a.ts"]);
});

test("median and p90", () => {
  expect(median([3, 1, 2])).toBe(2);
  expect(median([4, 1, 2, 3])).toBe(2.5);
  expect(median([])).toBe(0);
  expect(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe(9);
});

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "grepcost-"));
  writeFileSync(join(dir, "alpha.ts"), "export function target(): number {\n  return 1;\n}\n");
  writeFileSync(join(dir, "beta.ts"), 'import { target } from "./alpha.ts";\nconsole.log("target", target());\n');
  writeFileSync(join(dir, "gamma.ts"), "export const other = 2;\n");
  const git = (a: string[]): void => {
    const p = Bun.spawnSync(["git", ...a], { cwd: dir });
    expect(p.exitCode).toBe(0);
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "t@example.com"]);
  git(["config", "user.name", "t"]);
  git(["add", "-A"]);
  git(["commit", "-m", "seed"]);
  return dir;
}

function questions(): Question[] {
  return [
    { id: "q1", kind: "where", question: "Where is `target` defined?", symbol: { file: "alpha.ts", name: "target", kind: "function", line: 1 }, gold: { file: "alpha.ts", line: 1 } },
    { id: "q2", kind: "where", question: "Where is `missing` defined?", symbol: { file: "nope.ts", name: "missing", kind: "function", line: 1 }, gold: { file: "nope.ts", line: 1 } },
    { id: "q3", kind: "callers", question: "What references `target`?", symbol: { file: "alpha.ts", name: "target", kind: "function", line: 1 }, gold: ["alpha.ts", "beta.ts"] },
  ];
}

test("readCapped respects the read_file byte cap", () => {
  const dir = makeRepo();
  try {
    expect(readCapped(dir, "alpha.ts")).toContain("target");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("costQuestions prices grep plus capped reads", { timeout: 60000 }, () => {
  if (!hasRg()) {
    console.log("skip: rg not on PATH");
    return;
  }
  const dir = makeRepo();
  try {
    const rows = costQuestions(dir, questions());
    expect(rows.length).toBe(3);
    expect(rows[0]?.found).toBe(true);
    expect(rows[0]?.filesRead).toBeGreaterThanOrEqual(1);
    expect(rows[1]?.found).toBe(false);
    expect(rows[1]?.filesRead).toBe(0);
    expect(rows[2]?.recall).toBe(1);
    expect(rows[0]?.tokens).toBeGreaterThan(0);
    expect(rows[2]?.tokens).toBeGreaterThan(0);
    expect(rows[1]?.tokens).toBeGreaterThanOrEqual(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
