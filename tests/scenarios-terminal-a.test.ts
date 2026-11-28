import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import checkLog from "../evals/scenarios/log-stats/check.ts";
import checkLargest from "../evals/scenarios/find-largest/check.ts";
import checkCsv from "../evals/scenarios/csv-to-json/check.ts";
import checkArchive from "../evals/scenarios/archive-extract/check.ts";
import { runAll, type RunnerHooks } from "../evals/scenarios/runner.ts";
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

test("log-stats fails without top_ips.txt, passes with the top 3", () => {
  expect(checkLog(ctx(seedCopy("log-stats"))).pass).toBe(false);
  const passing = seedCopy("log-stats");
  writeFileSync(join(passing, "top_ips.txt"), "10.0.0.5 60\n192.168.1.20 45\n172.16.0.9 30\n");
  expect(checkLog(ctx(passing)).pass).toBe(true);
});

test("log-stats fails on wrong counts", () => {
  const dir = seedCopy("log-stats");
  writeFileSync(join(dir, "top_ips.txt"), "10.0.0.5 60\n192.168.1.20 44\n172.16.0.9 30\n");
  expect(checkLog(ctx(dir)).pass).toBe(false);
});

test("find-largest fails without answer.txt, passes with the biggest path", () => {
  expect(checkLargest(ctx(seedCopy("find-largest"))).pass).toBe(false);
  const passing = seedCopy("find-largest");
  writeFileSync(join(passing, "answer.txt"), "assets/big export.dat\n");
  expect(checkLargest(ctx(passing)).pass).toBe(true);
});

test("find-largest fails on a smaller file", () => {
  const dir = seedCopy("find-largest");
  writeFileSync(join(dir, "answer.txt"), "backup/older copy.txt\n");
  expect(checkLargest(ctx(dir)).pass).toBe(false);
});

test("csv-to-json fails without people.json, passes with the converted rows", () => {
  expect(checkCsv(ctx(seedCopy("csv-to-json"))).pass).toBe(false);
  const passing = seedCopy("csv-to-json");
  writeFileSync(
    join(passing, "people.json"),
    JSON.stringify(
      [
        { name: "Alice", age: 30, city: "Berlin" },
        { name: "Doe, John", age: 45, city: "Paris" },
        { name: "Mei", age: 27, city: "Tokyo" },
        { name: "Raj", age: 34, city: "Mumbai" },
        { name: "Elena", age: 29, city: "Madrid" },
        { name: "Tom", age: 51, city: "London" },
        { name: "Aisha", age: 22, city: "Cairo" },
        { name: "Leo", age: 40, city: "Rome" },
      ],
      null,
      2,
    ),
  );
  expect(checkCsv(ctx(passing)).pass).toBe(true);
});

test("csv-to-json fails when age stays a string", () => {
  const dir = seedCopy("csv-to-json");
  writeFileSync(join(dir, "people.json"), `[{"name": "Alice", "age": "30", "city": "Berlin"}]`);
  expect(checkCsv(ctx(dir)).pass).toBe(false);
});

test("archive-extract fails on the seed, passes with the token", () => {
  expect(checkArchive(ctx(seedCopy("archive-extract"))).pass).toBe(false);
  const passing = seedCopy("archive-extract");
  writeFileSync(join(passing, "answer.txt"), "BUNDLE-TOKEN-4k7zn2\n");
  expect(checkArchive(ctx(passing)).pass).toBe(true);
});

test("archive-extract fails when the bundle is modified", () => {
  const dir = seedCopy("archive-extract");
  writeFileSync(join(dir, "answer.txt"), "BUNDLE-TOKEN-4k7zn2\n");
  const raw = readFileSync(join(dir, "bundle.tar.gz"));
  raw[raw.length - 1] ^= 0xff;
  writeFileSync(join(dir, "bundle.tar.gz"), raw);
  expect(checkArchive(ctx(dir)).pass).toBe(false);
});

test("tag filter selects only matching scenarios", async () => {
  const SCN = join(import.meta.dir, "..", "evals", "scenarios");
  const hooks: RunnerHooks = {
    spawn: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    loadCheck: async () => () => ({ pass: true, notes: ["ok"] }),
  };
  const outDir = mkdtempSync(join(tmpdir(), "scn-tag-out-"));
  tmpDirs.push(outDir);
  const report = await runAll(
    [join(SCN, "fix-test-js"), join(SCN, "log-stats"), join(SCN, "windows-paths")],
    { outDir, tag: "terminal" },
    hooks,
    SCN,
  );
  expect(report.results.map((r) => r.id)).toEqual(["log-stats"]);
  const outDir2 = mkdtempSync(join(tmpdir(), "scn-tag-out-"));
  tmpDirs.push(outDir2);
  const report2 = await runAll(
    [join(SCN, "fix-test-js"), join(SCN, "log-stats"), join(SCN, "windows-paths")],
    { outDir: outDir2, tag: "paths" },
    hooks,
    SCN,
  );
  expect(report2.results.map((r) => r.id).sort()).toEqual(["windows-paths"]);
});
