import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnResult } from "../evals/polyglot/grade.ts";
import { runAll } from "../evals/polyglot/runner.ts";
import { buildSummary, writeReport, type PolyReport } from "../evals/polyglot/report.ts";
import type { DoctorJson } from "../evals/scenarios/types.ts";

function writeSource(root: string): void {
  const js = join(root, "javascript", "exercises", "practice", "demo");
  mkdirSync(join(js, ".docs"), { recursive: true });
  mkdirSync(join(js, ".meta"), { recursive: true });
  writeFileSync(join(js, ".docs", "instructions.md"), "# Demo\nReturn one.");
  writeFileSync(join(js, ".meta", "config.json"), JSON.stringify({ files: { solution: ["demo.js"], test: ["demo.spec.js"] } }));
  writeFileSync(join(js, "demo.js"), "export const answer = () => 0;\n");
  writeFileSync(join(js, "demo.spec.js"), "import { answer } from './demo';\ntest('one', () => { expect(answer()).toEqual(1); });\n");
  writeFileSync(join(js, "package.json"), JSON.stringify({ name: "x", scripts: { test: "x" } }));
  const py = join(root, "python", "exercises", "practice", "demo");
  mkdirSync(join(py, ".docs"), { recursive: true });
  mkdirSync(join(py, ".meta"), { recursive: true });
  writeFileSync(join(py, ".docs", "instructions.md"), "# Demo\nReturn one.");
  writeFileSync(join(py, ".meta", "config.json"), JSON.stringify({ files: { solution: ["demo.py"], test: ["demo_test.py"] } }));
  writeFileSync(join(py, "demo.py"), "def answer():\n    return 0\n");
  writeFileSync(
    join(py, "demo_test.py"),
    "import unittest\nfrom demo import answer\n\n\nclass DemoTest(unittest.TestCase):\n    def test_one(self):\n        self.assertEqual(answer(), 1)\n",
  );
}

function doctorLine(): string {
  const d: DoctorJson = {
    sessionId: "sess-1",
    runIds: ["run-1"],
    totals: {
      modelCalls: 1, toolCalls: 2, toolCallsByTool: {}, tokensIn: 10,
      tokensCached: 0, tokensNew: 10, tokensOut: 5, tokensReasoning: 0,
      costUsd: 0.04, cacheShare: 0, wallTimeMs: 1000, modelCallsPerToolCall: 0.5,
    },
    findings: [],
  };
  return `${JSON.stringify(d)}\n`;
}

function makeHooks(fixOnRetry: boolean): { spawn: (argv: string[], opts: { cwd?: string; timeoutMs: number }) => Promise<SpawnResult> } {
  const counts = new Map<string, number>();
  return {
    spawn: async (argv, opts) => {
      if (argv.includes("doctor")) return { exitCode: 0, stdout: doctorLine(), stderr: "" };
      if (argv[0] === "bun" || argv[0] === "python") {
        const dir = opts.cwd!;
        const files = argv[0] === "bun" ? ["demo.js"] : ["demo.py"];
        const text = readFileSync(join(dir, files[0]!), "utf8");
        if (text.includes("CORRECT")) return { exitCode: 0, stdout: "ok", stderr: "" };
        return { exitCode: 1, stdout: "FAIL wrong answer", stderr: "" };
      }
      const i = argv.indexOf("--project-root");
      const dir = argv[i + 1]!;
      const n = (counts.get(dir) ?? 0) + 1;
      counts.set(dir, n);
      const good = fixOnRetry && n >= 2;
      const jsFile = join(dir, "demo.js");
      const pyFile = join(dir, "demo.py");
      if (existsSync(jsFile)) writeFileSync(jsFile, good ? "export const answer = () => 1; // CORRECT\n" : "export const answer = () => 0;\n");
      if (existsSync(pyFile)) writeFileSync(pyFile, good ? "def answer():\n    return 1  # CORRECT\n" : "def answer():\n    return 0\n");
      return {
        exitCode: 0,
        stdout: `{"method":"event","params":{"sessionId":"sess-${n}","item":{"type":"assistant_message","text":"done"}}}\n`,
        stderr: "",
      };
    },
  };
}

test("runAll with fake spawn passes on try 2 and reports cost per success", async () => {
  const root = mkdtempSync(join(tmpdir(), "poly-rep-src-"));
  const outDir = mkdtempSync(join(tmpdir(), "poly-rep-out-"));
  try {
    writeSource(root);
    const subsetPath = join(root, "subset.json");
    writeFileSync(subsetPath, JSON.stringify({ javascript: ["demo"], python: ["demo"] }));
    const report = await runAll(root, subsetPath, { outDir, tries: 2, mode: "auto" }, makeHooks(true), root);
    expect(report.results.length).toBe(2);
    for (const r of report.results) {
      expect(r.pass1).toBe(false);
      expect(r.pass2).toBe(true);
      expect(r.execExits).toEqual([0, 0]);
      expect(r.keptDir).toBeNull();
      expect(r.costUsd).toBeCloseTo(0.08, 6);
    }
    expect(existsSync(join(outDir, "results.json"))).toBe(true);
    const md = readFileSync(join(outDir, "summary.md"), "utf8");
    expect(md).toContain("0/2 pass@1, 2/2 pass@2");
    expect(md).toContain("cost/success $0.0800");
    expect(md).toContain("| javascript | demo | FAIL | pass |");
    rmSync(report.runRoot, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("runAll with tries 1 keeps failing dirs and prints n/a without successes", async () => {
  const root = mkdtempSync(join(tmpdir(), "poly-rep2-src-"));
  const outDir = mkdtempSync(join(tmpdir(), "poly-rep2-out-"));
  try {
    writeSource(root);
    const subsetPath = join(root, "subset.json");
    writeFileSync(subsetPath, JSON.stringify({ javascript: ["demo"] }));
    const report = await runAll(root, subsetPath, { outDir, tries: 1, mode: "auto" }, makeHooks(false), root);
    expect(report.results.length).toBe(1);
    expect(report.results[0]!.pass2).toBe(false);
    expect(report.results[0]!.execExits).toEqual([0]);
    expect(report.results[0]!.keptDir).not.toBeNull();
    const md = readFileSync(join(outDir, "summary.md"), "utf8");
    expect(md).toContain("cost/success n/a");
    expect(md).toContain("calls/success n/a");
    expect(md).toContain("## javascript/demo (FAIL)");
    rmSync(report.results[0]!.keptDir!, { recursive: true, force: true });
    rmSync(report.runRoot, { recursive: true, force: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("summary writer counts doctor codes and lists findings under failures", () => {
  const outDir = mkdtempSync(join(tmpdir(), "poly-rep3-out-"));
  try {
    const doctor: DoctorJson = {
      sessionId: "s", runIds: [],
      totals: {
        modelCalls: 0, toolCalls: 0, toolCallsByTool: {}, tokensIn: 0,
        tokensCached: 0, tokensNew: 0, tokensOut: 0, tokensReasoning: 0,
        costUsd: 0, cacheShare: 0, wallTimeMs: 0, modelCallsPerToolCall: 0,
      },
      findings: [{ level: "error", code: "no-write", message: "agent never wrote", eventIds: [] }],
    };
    const report: PolyReport = {
      results: [
        { lang: "python", name: "demo", pass1: false, pass2: false, testChanged: true, execExits: [1], toolCalls: 0, modelCalls: 0, tokensIn: 0, tokensOut: 0, costUsd: 0, wallMs: 500, docErrors: 1, docWarns: 0, keptDir: "/tmp/keep" },
      ],
      doctorById: { "python/demo": doctor },
    };
    const { jsonPath, mdPath } = writeReport(outDir, report);
    expect(JSON.parse(readFileSync(jsonPath, "utf8"))).toEqual({ results: report.results });
    const md = readFileSync(mdPath, "utf8");
    expect(md).toContain("doctor codes: no-write x1");
    expect(md).toContain("doctor [error] no-write: agent never wrote");
    expect(md).toContain("test changed: true");
    expect(md).toContain("/tmp/keep");
    expect(buildSummary({ results: [], doctorById: {} })).toContain("0/0 pass@1");
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
