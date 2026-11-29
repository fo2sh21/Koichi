import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import checkFix from "../evals/scenarios/fix-test-js/check.ts";
import checkPy from "../evals/scenarios/py-cli-flag/check.ts";
import checkRename from "../evals/scenarios/rename-across-files/check.ts";
import checkGit from "../evals/scenarios/git-branch-commit/check.ts";
import checkServer from "../evals/scenarios/dev-server/check.ts";
import checkSetup from "../evals/scenarios/missing-dep-recover/check.ts";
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

function git(dir: string, args: string[]): void {
  const p = Bun.spawnSync(["git", ...args], { cwd: dir });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString().slice(0, 200)}`);
}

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
  expect(checkRename(ctx(failing)).pass).toBe(false);
  const passing = seedCopy("rename-across-files");
  for (const f of ["calc.js", "cart.js", "invoice.js", "report.js", "summary.js"]) {
    const p = join(passing, f);
    writeFileSync(p, readFileSync(p, "utf8").replaceAll("calcTotal", "computeTotal"));
  }
  expect(checkRename(ctx(passing)).pass).toBe(true);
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
