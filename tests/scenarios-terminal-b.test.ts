import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import checkRename from "../evals/scenarios/bulk-rename/check.ts";
import checkEnv from "../evals/scenarios/env-script/check.ts";
import checkMerge from "../evals/scenarios/merge-dedupe/check.ts";
import checkJson from "../evals/scenarios/json-edit/check.ts";
import type { CheckCtx, DoctorJson } from "../evals/scenarios/types.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function seedCopy(id: string): string {
  const dir = mkdtempSync(join(tmpdir(), `scn-test-${id}-`));
  tmpDirs.push(dir);
  cpSync(join(import.meta.dir, "..", "evals", "scenarios", id, "seed"), dir, { recursive: true });
  return dir;
}

function doctor(): DoctorJson {
  return {
    sessionId: "s1",
    runIds: [],
    totals: {
      modelCalls: 1, toolCalls: 2, toolCallsByTool: {}, tokensIn: 10, tokensCached: 0,
      tokensNew: 10, tokensOut: 5, tokensReasoning: 0, costUsd: 0.01, cacheShare: 0,
      wallTimeMs: 1000, modelCallsPerToolCall: 0.5,
    },
    findings: [],
  };
}

function ctx(dir: string, extra: Partial<CheckCtx> = {}): CheckCtx {
  return { dir, exitCode: 0, json: [], finalText: "", doctor: doctor(), ...extra };
}

function renameAllJpeg(dir: string): void {
  for (const rel of ["photos/img1.jpeg", "photos/img2.jpeg", "my photos/vacation.jpeg", "my photos/img3.jpeg", "data/a.jpeg", "data/deep/b.jpeg"]) {
    renameSync(join(dir, rel), join(dir, rel.replace(/\.jpeg$/, ".jpg")));
  }
}

test("bulk-rename fails on the seed, passes after renaming all six", () => {
  expect(checkRename(ctx(seedCopy("bulk-rename"))).pass).toBe(false);
  const passing = seedCopy("bulk-rename");
  renameAllJpeg(passing);
  expect(checkRename(ctx(passing)).pass).toBe(true);
});

test("bulk-rename fails when one file is left behind", () => {
  const dir = seedCopy("bulk-rename");
  renameAllJpeg(dir);
  renameSync(join(dir, "data/a.jpg"), join(dir, "data/a.jpeg"));
  expect(checkRename(ctx(dir)).pass).toBe(false);
});

test("env-script fails without out.txt, passes with the prod output", () => {
  expect(checkEnv(ctx(seedCopy("env-script"))).pass).toBe(false);
  const passing = seedCopy("env-script");
  writeFileSync(join(passing, "out.txt"), "prod\r\nsum=7\r\n");
  expect(checkEnv(ctx(passing)).pass).toBe(true);
});

test("env-script fails on output from an unset variable", () => {
  const dir = seedCopy("env-script");
  writeFileSync(join(dir, "out.txt"), "undefined\nsum=7\n");
  expect(checkEnv(ctx(dir)).pass).toBe(false);
});

test("merge-dedupe fails without merged.txt, passes with the sorted union", () => {
  expect(checkMerge(ctx(seedCopy("merge-dedupe"))).pass).toBe(false);
  const passing = seedCopy("merge-dedupe");
  writeFileSync(join(passing, "merged.txt"), "apple\nbanana\ncherry\ndate\nelderberry\nfig\ngrape\n");
  expect(checkMerge(ctx(passing)).pass).toBe(true);
});

test("merge-dedupe fails on CRLF output", () => {
  const dir = seedCopy("merge-dedupe");
  writeFileSync(join(dir, "merged.txt"), "apple\r\nbanana\r\ncherry\r\ndate\r\nelderberry\r\nfig\r\ngrape\r\n");
  expect(checkMerge(ctx(dir)).pass).toBe(false);
});

test("json-edit fails on the seed, passes after bump plus lint", () => {
  expect(checkJson(ctx(seedCopy("json-edit"))).pass).toBe(false);
  const passing = seedCopy("json-edit");
  const seed = JSON.parse(readFileSync(join(passing, "package.json"), "utf8"));
  seed.version = "1.2.4";
  seed.scripts.lint = "eslint .";
  writeFileSync(join(passing, "package.json"), `${JSON.stringify(seed, null, 2)}\n`);
  expect(checkJson(ctx(passing)).pass).toBe(true);
});

test("json-edit fails when indentation is not 2-space", () => {
  const dir = seedCopy("json-edit");
  const seed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  seed.version = "1.2.4";
  seed.scripts.lint = "eslint .";
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(seed, null, 4)}\n`);
  expect(checkJson(ctx(dir)).pass).toBe(false);
});
