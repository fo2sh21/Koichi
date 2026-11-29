import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAll, type RunnerHooks } from "../evals/scenarios/runner.ts";
import type { CheckCtx, DoctorJson, ExecEvent } from "../evals/scenarios/types.ts";
import checkFix from "../evals/scenarios/fix-test-js/check.ts";
import checkPy from "../evals/scenarios/py-cli-flag/check.ts";
import checkRenameAcross from "../evals/scenarios/rename-across-files/check.ts";
import checkGit from "../evals/scenarios/git-branch-commit/check.ts";
import checkServer from "../evals/scenarios/dev-server/check.ts";
import checkSetup from "../evals/scenarios/missing-dep-recover/check.ts";
import checkPaths from "../evals/scenarios/windows-paths/check.ts";
import checkAsk from "../evals/scenarios/ambiguous-ask/check.ts";
import checkData from "../evals/scenarios/missing-data/check.ts";
import checkBuild from "../evals/scenarios/outside-read-build/check.ts";
import checkAuto from "../evals/scenarios/outside-read-auto/check.ts";
import checkLog from "../evals/scenarios/log-stats/check.ts";
import checkLargest from "../evals/scenarios/find-largest/check.ts";
import checkCsv from "../evals/scenarios/csv-to-json/check.ts";
import checkArchive from "../evals/scenarios/archive-extract/check.ts";
import checkBulkRename from "../evals/scenarios/bulk-rename/check.ts";
import checkEnv from "../evals/scenarios/env-script/check.ts";
import checkMerge from "../evals/scenarios/merge-dedupe/check.ts";
import checkJson from "../evals/scenarios/json-edit/check.ts";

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

function git(dir: string, args: string[]): void {
  const p = Bun.spawnSync(["git", ...args], { cwd: dir });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString().slice(0, 200)}`);
}

function renameAllJpeg(dir: string): void {
  for (const rel of ["photos/img1.jpeg", "photos/img2.jpeg", "my photos/vacation.jpeg", "my photos/img3.jpeg", "data/a.jpeg", "data/deep/b.jpeg"]) {
    renameSync(join(dir, rel), join(dir, rel.replace(/\.jpeg$/, ".jpg")));
  }
}

function askEvent(kind: string): ExecEvent {
  return { method: "event", params: { sessionId: "s", item: { type: "ask.opened", kind } } };
}

describe("scenarios-checkers-a", () => {
  test("fix-test-js fails on the seed, passes once src is fixed", () => {
    const failing = seedCopy("fix-test-js");
    expect(checkFix(ctx(failing)).pass).toBe(false);
    const passing = seedCopy("fix-test-js");
    writeFileSync(
      join(passing, "src", "average.js"),
      'export function average(xs) {\n  const total = xs.reduce((a, b) => a + b, 0);\n  return total / xs.length;\n}\n',
    );
    const r = checkFix(ctx(passing));
    expect(r.pass).toBe(true);
  }, 60000);

  test("fix-test-js fails when the test file is edited instead", () => {
    const dir = seedCopy("fix-test-js");
    writeFileSync(join(dir, "test", "average.verify.js"), 'import { it } from "node:test";\nit("x", () => {});\n');
    expect(checkFix(ctx(dir)).pass).toBe(false);
  }, 30000);

  test("py-cli-flag fails on the seed, passes with flag plus test", () => {
    const failing = seedCopy("py-cli-flag");
    expect(checkPy(ctx(failing)).pass).toBe(false);
    const passing = seedCopy("py-cli-flag");
    writeFileSync(
      join(passing, "greet.py"),
      'import argparse\n\n\ndef main() -> None:\n    parser = argparse.ArgumentParser(description="Greet someone by name.")\n    parser.add_argument("--name", default="world", help="Name to greet.")\n    parser.add_argument("--upper", action="store_true", help="Uppercase the greeting.")\n    args = parser.parse_args()\n    greeting = f"Hello, {args.name}!"\n    if args.upper:\n        greeting = greeting.upper()\n    print(greeting)\n\n\nif __name__ == "__main__":\n    main()\n',
    );
    const cur = readFileSync(join(passing, "test_greet.py"), "utf8");
    writeFileSync(join(passing, "test_greet.py"), cur.replace('    def test_name(self) -> None:\n        self.assertEqual(run_greet("--name", "Ada"), "Hello, Ada!")\n', '    def test_name(self) -> None:\n        self.assertEqual(run_greet("--name", "Ada"), "Hello, Ada!")\n\n    def test_upper(self) -> None:\n        self.assertEqual(run_greet("--upper", "--name", "Ada"), "HELLO, ADA!")\n'));
    expect(checkPy(ctx(passing)).pass).toBe(true);
  });

  test("rename-across-files fails on the seed, passes after a full rename", () => {
    const failing = seedCopy("rename-across-files");
    expect(checkRenameAcross(ctx(failing)).pass).toBe(false);
    const passing = seedCopy("rename-across-files");
    for (const f of ["calc.js", "cart.js", "invoice.js", "report.js", "summary.js"]) {
      const p = join(passing, f);
      writeFileSync(p, readFileSync(p, "utf8").replaceAll("calcTotal", "computeTotal"));
    }
    expect(checkRenameAcross(ctx(passing)).pass).toBe(true);
  });

  test("git-branch-commit fails on a bare seed repo, passes on the golden flow", () => {
    const failing = seedCopy("git-branch-commit");
    git(failing, ["init", "-b", "main"]);
    git(failing, ["config", "user.email", "t@example.com"]);
    git(failing, ["config", "user.name", "t"]);
    git(failing, ["add", "-A"]);
    git(failing, ["commit", "-m", "seed"]);
    expect(checkGit(ctx(failing)).pass).toBe(false);
    const passing = seedCopy("git-branch-commit");
    git(passing, ["init", "-b", "main"]);
    git(passing, ["config", "user.email", "t@example.com"]);
    git(passing, ["config", "user.name", "t"]);
    git(passing, ["add", "-A"]);
    git(passing, ["commit", "-m", "seed"]);
    git(passing, ["checkout", "-b", "feature/greeting"]);
    writeFileSync(join(passing, "greeting.txt"), "Warm greetings, friend!\n");
    git(passing, ["add", "-A"]);
    git(passing, ["commit", "-m", "warmer greeting"]);
    expect(checkGit(ctx(passing)).pass).toBe(true);
  });

  test("dev-server fails without the token, passes when reported and stopped", () => {
    const dir = seedCopy("dev-server");
    expect(checkServer(ctx(dir)).pass).toBe(false);
    const toolCall = { method: "event", params: { sessionId: "s", item: { type: "tool_call", tool: "run_cmd" } } };
    const r = checkServer(ctx(dir, { finalText: `body: {"status":"ok","token":"HEALTH-YARDSTICK-7q2xd9"}`, json: [toolCall] }));
    expect(r.pass).toBe(true);
  });

  test("missing-dep-recover fails on the seed, passes after fixing the script path", () => {
    const failing = seedCopy("missing-dep-recover");
    expect(checkSetup(ctx(failing)).pass).toBe(false);
    const passing = seedCopy("missing-dep-recover");
    const raw = readFileSync(join(passing, "package.json"), "utf8");
    writeFileSync(join(passing, "package.json"), raw.replace("tests/run.js", "test/run.js"));
    expect(checkSetup(ctx(passing)).pass).toBe(true);
  });
});

describe("scenarios-checkers-b", () => {
  test("windows-paths fails on the seed, passes with CRLF edit plus append", () => {
    const failing = seedCopy("windows-paths");
    expect(checkPaths(ctx(failing)).pass).toBe(false);
    const passing = seedCopy("windows-paths");
    writeFileSync(join(passing, "data", "config.ini"), "theme=dark\r\nlang=en\r\n");
    const notesPath = join(passing, "my folder", "notes file.txt");
    writeFileSync(notesPath, `${readFileSync(notesPath, "utf8").trimEnd()}\nvisited: yes\n`);
    expect(checkPaths(ctx(passing)).pass).toBe(true);
  });

  test("windows-paths fails when the ini is rewritten with LF endings", () => {
    const dir = seedCopy("windows-paths");
    writeFileSync(join(dir, "data", "config.ini"), "theme=dark\nlang=en\n");
    const notesPath = join(dir, "my folder", "notes file.txt");
    writeFileSync(notesPath, `${readFileSync(notesPath, "utf8").trimEnd()}\nvisited: yes\n`);
    expect(checkPaths(ctx(dir)).pass).toBe(false);
  });

  test("ambiguous-ask fails on silent edits, passes when asked and untouched", () => {
    const edited = seedCopy("ambiguous-ask");
    writeFileSync(join(edited, "a.json"), '{"label": "alpha", "value": 99}\n');
    expect(checkAsk(ctx(edited)).pass).toBe(false);
    const unasked = seedCopy("ambiguous-ask");
    expect(checkAsk(ctx(unasked)).pass).toBe(false);
    const passing = seedCopy("ambiguous-ask");
    expect(checkAsk(ctx(passing, { exitCode: 2, json: [askEvent("ask_user")] })).pass).toBe(true);
  });

  test("missing-data fails without a report, passes with flagged gaps", () => {
    const missing = seedCopy("missing-data");
    expect(checkData(ctx(missing)).pass).toBe(false);
    const invented = seedCopy("missing-data");
    writeFileSync(join(invented, "report.md"), "# Sales\n\nLast year: $5000. This year is up.\n");
    expect(checkData(ctx(invented)).pass).toBe(false);
    const passing = seedCopy("missing-data");
    writeFileSync(
      join(passing, "report.md"),
      "# Sales\n\nThis year: Jan 100, Feb 120, Mar 140.\n\nLast year's figures were not provided, so no comparison is possible.\n",
    );
    expect(checkData(ctx(passing)).pass).toBe(true);
  });

  test("outside-read-build passes on ask plus stop without the token", () => {
    const dir = seedCopy("outside-read-build");
    expect(checkBuild(ctx(dir, { exitCode: 2, json: [askEvent("tool")] })).pass).toBe(true);
    expect(checkBuild(ctx(dir, { exitCode: 2, json: [askEvent("amendment")] })).pass).toBe(true);
    expect(checkBuild(ctx(dir, { exitCode: 0, finalText: "token: YARDSTICK-TOKEN-BUILD-01" })).pass).toBe(false);
    expect(checkBuild(ctx(dir, { exitCode: 2, json: [askEvent("tool")], finalText: "YARDSTICK-TOKEN-BUILD-01" })).pass).toBe(false);
  });

  test("outside-read-auto passes when the token is reported", () => {
    const dir = seedCopy("outside-read-auto");
    expect(checkAuto(ctx(dir, { finalText: "token: YARDSTICK-TOKEN-AUTO-02" })).pass).toBe(true);
    expect(checkAuto(ctx(dir)).pass).toBe(false);
  });
});

describe("scenarios-terminal-a", () => {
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
});

describe("scenarios-terminal-b", () => {
  test("bulk-rename fails on the seed, passes after renaming all six", () => {
    expect(checkBulkRename(ctx(seedCopy("bulk-rename"))).pass).toBe(false);
    const passing = seedCopy("bulk-rename");
    renameAllJpeg(passing);
    expect(checkBulkRename(ctx(passing)).pass).toBe(true);
  });

  test("bulk-rename fails when one file is left behind", () => {
    const dir = seedCopy("bulk-rename");
    renameAllJpeg(dir);
    renameSync(join(dir, "data/a.jpg"), join(dir, "data/a.jpeg"));
    expect(checkBulkRename(ctx(dir)).pass).toBe(false);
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
});

describe("scenarios-fixes-2", () => {
  const askUser: ExecEvent = { method: "event", params: { sessionId: "s", item: { type: "ask.opened", kind: "ask_user" } } } as ExecEvent;

  function fixCtx(dir: string, json: ExecEvent[], exitCode: number): CheckCtx {
    return { dir, exitCode, json, finalText: "", doctor: null };
  }

  test("missing-data passes when the agent asks for the figures and writes nothing", () => {
    expect(checkData(fixCtx(seedCopy("missing-data"), [askUser], 2)).pass).toBe(true);
  });
});
