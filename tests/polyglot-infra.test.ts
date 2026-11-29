import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnResult } from "../evals/polyglot/grade.ts";
import { execArgv, runAll, type PolyHooks } from "../evals/polyglot/runner.ts";

function writeSource(root: string): void {
  const js = join(root, "javascript", "exercises", "practice", "demo");
  mkdirSync(join(js, ".docs"), { recursive: true });
  mkdirSync(join(js, ".meta"), { recursive: true });
  writeFileSync(join(js, ".docs", "instructions.md"), "# Demo\nReturn one.");
  writeFileSync(join(js, ".meta", "config.json"), JSON.stringify({ files: { solution: ["demo.js"], test: ["demo.spec.js"] } }));
  writeFileSync(join(js, "demo.js"), "export const answer = () => 0;\n");
  writeFileSync(join(js, "demo.spec.js"), "import { answer } from './demo';\ntest('one', () => { expect(answer()).toEqual(1); });\n");
}

function doctorLine(modelCalls: number): string {
  return `${JSON.stringify({ sessionId: "sess-1", runIds: ["run-1"], totals: { modelCalls, toolCalls: 2, toolCallsByTool: {}, tokensIn: 10, tokensCached: 0, tokensNew: 10, tokensOut: 5, tokensReasoning: 0, costUsd: 0.04, cacheShare: 0, wallTimeMs: 1000, modelCallsPerToolCall: 0.5 }, findings: [] })}\n`;
}

function makeHooks(opts: { execExit: number; execStderr: string; modelCalls: number; gradePass: boolean; counts: Map<string, number> }): PolyHooks {
  return {
    spawn: async (argv, o): Promise<SpawnResult> => {
      if (argv.includes("doctor")) return { exitCode: 0, stdout: doctorLine(opts.modelCalls), stderr: "" };
      if (argv[0] === "bun" || argv[0] === "python") {
        return opts.gradePass
          ? { exitCode: 0, stdout: "ok", stderr: "" }
          : { exitCode: 1, stdout: "FAIL wrong answer", stderr: "" };
      }
      const i = argv.indexOf("--project-root");
      const dir = argv[i + 1]!;
      opts.counts.set(dir, (opts.counts.get(dir) ?? 0) + 1);
      return { exitCode: opts.execExit, stdout: "", stderr: opts.execStderr };
    },
  };
}

async function runInfraFixture(opts: { execExit: number; execStderr: string; modelCalls: number; gradePass: boolean; tries: number }) {
  const root = mkdtempSync(join(tmpdir(), "poly-infra-src-"));
  const outDir = mkdtempSync(join(tmpdir(), "poly-infra-out-"));
  const counts = new Map<string, number>();
  writeSource(root);
  const subsetPath = join(root, "subset.json");
  writeFileSync(subsetPath, JSON.stringify({ javascript: ["demo"] }));
  const report = await runAll(root, subsetPath, { outDir, tries: opts.tries, mode: "auto" }, makeHooks({ ...opts, counts }), root);
  return { root, outDir, counts, report };
}

test("exit 3 with zero model calls retries once and marks infraError", async () => {
  const { root, outDir, counts, report } = await runInfraFixture({ execExit: 3, execStderr: `E${"x".repeat(5000)}`, modelCalls: 0, gradePass: false, tries: 1 });
  try {
    expect(report.results.length).toBe(1);
    const r = report.results[0]!;
    expect(r.pass2).toBe(false);
    expect(r.infraError).toBe(true);
    expect(r.execExits).toEqual([3, 3]);
    expect([...counts.values()]).toEqual([2]);
    expect(r.execStderr?.length).toBe(2);
    for (const tail of r.execStderr ?? []) expect(tail.length).toBe(2048);
    const json = JSON.parse(readFileSync(join(outDir, "results.json"), "utf8")) as { results: typeof report.results };
    expect(json.results[0]!.execStderr?.length).toBe(2);
    expect(json.results[0]!.execStderr?.[0]?.length).toBe(2048);
    expect(json.results[0]!.infraError).toBe(true);
    const md = readFileSync(join(outDir, "summary.md"), "utf8");
    expect(md).toContain("| javascript | demo | FAIL | INFRA |");
    expect(md).toContain("## javascript/demo (INFRA)");
    expect(md).toContain("exec stderr (try 1, exit 3)");
    expect(md).not.toContain("## javascript/demo (FAIL)");
    if (r.keptDir !== null) rmSync(r.keptDir, { recursive: true, force: true });
    rmSync(report.runRoot, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("exit 3 with model calls is a plain failure with no retry", async () => {
  const { root, outDir, counts, report } = await runInfraFixture({ execExit: 3, execStderr: "boom", modelCalls: 1, gradePass: false, tries: 1 });
  try {
    const r = report.results[0]!;
    expect(r.pass2).toBe(false);
    expect(r.infraError).toBe(false);
    expect(r.execExits).toEqual([3]);
    expect([...counts.values()]).toEqual([1]);
    expect(r.execStderr).toEqual(["boom"]);
    const md = readFileSync(join(outDir, "summary.md"), "utf8");
    expect(md).toContain("## javascript/demo (FAIL)");
    if (r.keptDir !== null) rmSync(r.keptDir, { recursive: true, force: true });
    rmSync(report.runRoot, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("clean exec keeps infraError false and no infra section", async () => {
  const { root, outDir, counts, report } = await runInfraFixture({ execExit: 0, execStderr: "", modelCalls: 1, gradePass: true, tries: 1 });
  try {
    const r = report.results[0]!;
    expect(r.pass2).toBe(true);
    expect(r.infraError).toBe(false);
    expect([...counts.values()]).toEqual([1]);
    const md = readFileSync(join(outDir, "summary.md"), "utf8");
    expect(md).not.toContain("INFRA");
    rmSync(report.runRoot, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

describe("polyglot-argv", () => {
  test("polyglot exec refuses asks so network and outside reads stay closed", () => {
    const argv = execArgv("H", "W", "S", "build", "m/x", "do it");
    expect(argv[argv.indexOf("--approve") + 1]).toBe("deny");
    expect(argv[argv.indexOf("--mode") + 1]).toBe("build");
  });
});
