import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRetryPrompt, buildTryPrompt, prepareExercise, readInstructions, resolveExercises, testCommandForLang, type ExerciseSpec } from "../evals/polyglot/prepare.ts";

function makeRoot(): string {
  return mkdtempSync(join(tmpdir(), "poly-test-"));
}

function writeFakeJs(root: string): string {
  const dir = join(root, "javascript", "exercises", "practice", "demo");
  mkdirSync(join(dir, ".docs"), { recursive: true });
  mkdirSync(join(dir, ".meta"), { recursive: true });
  writeFileSync(join(dir, ".docs", "instructions.md"), "# Demo\nDo things.");
  writeFileSync(join(dir, ".docs", "instructions.append.md"), "Extra hints.");
  writeFileSync(join(dir, ".meta", "config.json"), JSON.stringify({ files: { solution: ["demo.js"], test: ["demo.spec.js"] } }));
  writeFileSync(join(dir, ".meta", "proof.ci.js"), "export const answer = () => 42;\n");
  writeFileSync(join(dir, "demo.js"), "export const answer = () => { throw new Error('stub'); };\n");
  writeFileSync(
    join(dir, "demo.spec.js"),
    "import { answer } from './demo';\ntest('one', () => { expect(answer()).toEqual(1); });\nxit('two', () => { expect(answer()).toEqual(2); });\nxtest('three', () => { expect(answer()).toEqual(3); });\n",
  );
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "x", scripts: { test: "jest ./*" }, devDependencies: { jest: "^29.0.0" } }),
  );
  writeFileSync(join(dir, ".eslintrc"), "{}\n");
  writeFileSync(join(dir, ".npmrc"), "x\n");
  writeFileSync(join(dir, "babel.config.js"), "module.exports = {};\n");
  return dir;
}

function writeFakePy(root: string): string {
  const dir = join(root, "python", "exercises", "practice", "demo");
  mkdirSync(join(dir, ".docs"), { recursive: true });
  mkdirSync(join(dir, ".meta"), { recursive: true });
  writeFileSync(join(dir, ".docs", "instructions.md"), "# Demo\nParse words.");
  writeFileSync(join(dir, ".meta", "config.json"), JSON.stringify({ files: { solution: ["demo.py"], test: ["demo_test.py"] } }));
  writeFileSync(join(dir, ".meta", "example.py"), "def answer(q):\n    return 1\n");
  writeFileSync(join(dir, "demo.py"), "def answer(q):\n    pass\n");
  writeFileSync(join(dir, "demo_test.py"), "import unittest\nfrom demo import answer\n");
  return dir;
}

test("resolveExercises reads solution and test names from config", () => {
  const root = makeRoot();
  try {
    writeFakeJs(root);
    writeFakePy(root);
    const specs = resolveExercises(root, { javascript: ["demo"], python: ["demo"] });
    expect(specs.map((s) => `${s.lang}/${s.name}`)).toEqual(["javascript/demo", "python/demo"]);
    expect(specs[0]).toMatchObject({ solutionFile: "demo.js", testFile: "demo.spec.js" });
    expect(specs[1]).toMatchObject({ solutionFile: "demo.py", testFile: "demo_test.py" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepare javascript strips meta/docs/junk, unskips tests, rewrites package.json", () => {
  const root = makeRoot();
  const tmpRoot = mkdtempSync(join(root, "tmp-"));
  try {
    writeFakeJs(root);
    const spec: ExerciseSpec = { lang: "javascript", name: "demo", sourceDir: join(root, "javascript", "exercises", "practice", "demo"), solutionFile: "demo.js", testFile: "demo.spec.js" };
    const prep = prepareExercise(root, spec, { tmpRoot });
    expect(prep.workDir.startsWith(tmpRoot)).toBe(true);
    expect(existsSync(join(prep.workDir, ".meta"))).toBe(false);
    expect(existsSync(join(prep.workDir, ".docs"))).toBe(false);
    expect(existsSync(join(prep.workDir, ".eslintrc"))).toBe(false);
    expect(existsSync(join(prep.workDir, ".npmrc"))).toBe(false);
    expect(existsSync(join(prep.workDir, "babel.config.js"))).toBe(false);
    const testText = readFileSync(join(prep.workDir, "demo.spec.js"), "utf8");
    expect(testText).not.toContain("xtest(");
    expect(testText).not.toContain("xit(");
    expect(testText).toContain("test('three'");
    const pkg = JSON.parse(readFileSync(join(prep.workDir, "package.json"), "utf8")) as unknown as { scripts: unknown; devDependencies?: unknown };
    expect(pkg.scripts).toEqual({ test: "bun test" });
    expect("devDependencies" in pkg).toBe(false);
    expect(prep.savedTestContent).toBe(testText);
    expect(readFileSync(prep.savedTestPath, "utf8")).toBe(testText);
    expect(prep.savedTestPath.startsWith(prep.workDir)).toBe(false);
    expect(prep.testCommand).toBe("bun test");
    expect(prep.instructions).toContain("Do things.");
    expect(prep.instructions).toContain("Extra hints.");
    const prompt = buildTryPrompt(prep);
    expect(prompt).toContain("`demo.js`");
    expect(prompt).toContain("`demo.spec.js`");
    expect(prompt).toContain("`bun test`");
    expect(prompt).toContain("Do things.");
    const retry = buildRetryPrompt(prep, `x\n${"y".repeat(9000)}`);
    expect(retry.length).toBeLessThan(5000);
    expect(retry).toContain("`demo.js`");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("prepare python keeps test file and builds pytest prompt", () => {
  const root = makeRoot();
  const tmpRoot = mkdtempSync(join(root, "tmp-"));
  try {
    writeFakePy(root);
    const spec: ExerciseSpec = { lang: "python", name: "demo", sourceDir: join(root, "python", "exercises", "practice", "demo"), solutionFile: "demo.py", testFile: "demo_test.py" };
    const prep = prepareExercise(root, spec, { tmpRoot });
    expect(existsSync(join(prep.workDir, ".meta"))).toBe(false);
    expect(readFileSync(join(prep.workDir, "demo_test.py"), "utf8")).toBe("import unittest\nfrom demo import answer\n");
    expect(prep.testCommand).toBe("python -m pytest -q");
    expect(testCommandForLang("python")).toBe("python -m pytest -q");
    expect(testCommandForLang("javascript")).toBe("bun test");
    expect(buildTryPrompt(prep)).toContain("`python -m pytest -q`");
    expect(readInstructions(join(root, "python", "exercises", "practice", "demo"))).toBe("# Demo\nParse words.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
