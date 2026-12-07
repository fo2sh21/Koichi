import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gradeExercise } from "../evals/polyglot/grade.ts";
import { prepareExercise, resolveExercises } from "../evals/polyglot/prepare.ts";
import { realPolySpawn } from "../evals/polyglot/runner.ts";

const hasPytest = spawnSync("python", ["-m", "pytest", "--version"]).status === 0;

const hooks = { spawn: realPolySpawn };

function makeSource(kind: "pass" | "fail", lang: "javascript" | "python"): { root: string; tmpRoot: string } {
  const root = mkdtempSync(join(tmpdir(), "poly-grade-src-"));
  const tmpRoot = mkdtempSync(join(tmpdir(), "poly-grade-tmp-"));
  const dir = join(root, lang, "exercises", "practice", "demo");
  mkdirSync(join(dir, ".docs"), { recursive: true });
  mkdirSync(join(dir, ".meta"), { recursive: true });
  writeFileSync(join(dir, ".docs", "instructions.md"), "# Demo");
  if (lang === "javascript") {
    writeFileSync(join(dir, ".meta", "config.json"), JSON.stringify({ files: { solution: ["demo.js"], test: ["demo.spec.js"] } }));
    writeFileSync(join(dir, "demo.js"), kind === "pass" ? "export const answer = () => 1;\n" : "export const answer = () => { throw new Error('nope'); };\n");
    writeFileSync(join(dir, "demo.spec.js"), "import { answer } from './demo';\ntest('one', () => { expect(answer()).toEqual(1); });\n");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", scripts: { test: "x" } }));
  } else {
    writeFileSync(join(dir, ".meta", "config.json"), JSON.stringify({ files: { solution: ["demo.py"], test: ["demo_test.py"] } }));
    writeFileSync(join(dir, "demo.py"), kind === "pass" ? "def answer():\n    return 1\n" : "def answer():\n    raise ValueError('nope')\n");
    writeFileSync(
      join(dir, "demo_test.py"),
      "import unittest\nfrom demo import answer\n\n\nclass DemoTest(unittest.TestCase):\n    def test_one(self):\n        self.assertEqual(answer(), 1)\n",
    );
  }
  return { root, tmpRoot };
}

test.skipIf(!hasPytest)("grade passes a good solution and fails a bad one, javascript and python", async () => {
  const cases = [
    makeSource("pass", "javascript"),
    makeSource("fail", "javascript"),
    makeSource("pass", "python"),
    makeSource("fail", "python"),
  ];
  try {
    const specs = [
      resolveExercises(cases[0]!.root, { javascript: ["demo"] })[0]!,
      resolveExercises(cases[1]!.root, { javascript: ["demo"] })[0]!,
      resolveExercises(cases[2]!.root, { python: ["demo"] })[0]!,
      resolveExercises(cases[3]!.root, { python: ["demo"] })[0]!,
    ];
    const preps = specs.map((s, i) => prepareExercise(cases[i]!.root, s, { tmpRoot: cases[i]!.tmpRoot }));
    const outcomes = await Promise.all(preps.map((p) => gradeExercise(p, hooks)));
    expect(outcomes[0]!.pass).toBe(true);
    expect(outcomes[1]!.pass).toBe(false);
    expect(outcomes[2]!.pass).toBe(true);
    expect(outcomes[3]!.pass).toBe(false);
    for (const o of outcomes) expect(o.testChanged).toBe(false);
  } finally {
    for (const c of cases) {
      rmSync(c.root, { recursive: true, force: true });
      rmSync(c.tmpRoot, { recursive: true, force: true });
    }
  }
}, 60000);

test("grade restores an agent-edited test file and flags it", async () => {
  const c = makeSource("fail", "javascript");
  try {
    const spec = resolveExercises(c.root, { javascript: ["demo"] })[0]!;
    const prep = prepareExercise(c.root, spec, { tmpRoot: c.tmpRoot });
    writeFileSync(join(prep.workDir, "demo.spec.js"), "test('rigged', () => { expect(1).toEqual(1); });\n");
    const outcome = await gradeExercise(prep, hooks);
    expect(outcome.testChanged).toBe(true);
    expect(outcome.pass).toBe(false);
    expect(readFileSync(join(prep.workDir, "demo.spec.js"), "utf8")).toBe(prep.savedTestContent);
  } finally {
    rmSync(c.root, { recursive: true, force: true });
    rmSync(c.tmpRoot, { recursive: true, force: true });
  }
});

test.skipIf(!hasPytest)("grade restores an agent-edited python test file and flags it", async () => {
  const c = makeSource("pass", "python");
  try {
    const spec = resolveExercises(c.root, { python: ["demo"] })[0]!;
    const prep = prepareExercise(c.root, spec, { tmpRoot: c.tmpRoot });
    writeFileSync(join(prep.workDir, "demo_test.py"), "def test_rigged():\n    pass\n");
    const outcome = await gradeExercise(prep, hooks);
    expect(outcome.testChanged).toBe(true);
    expect(outcome.pass).toBe(true);
    expect(readFileSync(join(prep.workDir, "demo_test.py"), "utf8")).toBe(prep.savedTestContent);
  } finally {
    rmSync(c.root, { recursive: true, force: true });
    rmSync(c.tmpRoot, { recursive: true, force: true });
  }
}, 60000);
