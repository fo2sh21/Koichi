import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAll, type RunnerHooks } from "../evals/scenarios/runner.ts";
import type { CheckCtx, DoctorJson } from "../evals/scenarios/types.ts";

const SCN = join(import.meta.dir, "..", "evals", "scenarios");

function doctorJson(): string {
  const d: DoctorJson = {
    sessionId: "sess-1",
    runIds: ["run-1"],
    totals: {
      modelCalls: 3, toolCalls: 4, toolCallsByTool: { read: 4 }, tokensIn: 100,
      tokensCached: 10, tokensNew: 90, tokensOut: 20, tokensReasoning: 0,
      costUsd: 0.02, cacheShare: 0.1, wallTimeMs: 5000, modelCallsPerToolCall: 0.75,
    },
    findings: [{ level: "info", code: "probe-files", message: "probe", eventIds: [1] }],
  };
  return JSON.stringify(d);
}

const hooks: RunnerHooks = {
  spawn: async (argv) => {
    if (argv.includes("doctor")) return { exitCode: 0, stdout: `${doctorJson()}\n`, stderr: "" };
    return {
      exitCode: 0,
      stdout: '{"method":"event","params":{"sessionId":"sess-1","item":{"type":"assistant_message","text":"done"}}}\n',
      stderr: "",
    };
  },
  loadCheck: async (scenarioDir) => {
    const id = scenarioDir.split(/[/\\]/).pop()!;
    return (ctx: CheckCtx) =>
      id === "fix-test-js"
        ? { pass: true, notes: ["ok"] }
        : { pass: false, notes: [`${id} failed on purpose`, `exit was ${ctx.exitCode}`] };
  },
};

test("runner writes results.json and summary.md with pass plus kept fail dir", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "scn-out-"));
  try {
    const report = await runAll([join(SCN, "fix-test-js"), join(SCN, "ambiguous-ask")], { outDir }, hooks, SCN);
    expect(report.results.map((r) => r.id)).toEqual(["fix-test-js", "ambiguous-ask"]);
    expect(report.results.find((r) => r.id === "fix-test-js")!.pass).toBe(true);
    const failed = report.results.find((r) => r.id === "ambiguous-ask")!;
    expect(failed.pass).toBe(false);
    expect(failed.keptDir).not.toBeNull();
    expect(existsSync(failed.keptDir!)).toBe(true);
    const results = JSON.parse(readFileSync(join(outDir, "results.json"), "utf8")) as {
      results: { id: string; pass: boolean }[];
    };
    expect(results.results.length).toBe(2);
    const md = readFileSync(join(outDir, "summary.md"), "utf8");
    expect(md).toContain("1/2 pass");
    expect(md).toContain("| fix-test-js | pass |");
    expect(md).toContain("## ambiguous-ask (FAIL)");
    expect(md).toContain("0E 0W");
    expect(md).toContain("doctor [info] probe-files: probe");
    expect(md).toContain(failed.keptDir!);
    rmSync(failed.keptDir!, { recursive: true, force: true });
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
