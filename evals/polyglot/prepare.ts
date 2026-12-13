import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_SOURCE = process.env["POLYGLOT_SOURCE"] ?? "polyglot-benchmark";

export type PolyLang = "javascript" | "python";

export interface ExerciseSpec {
  lang: PolyLang;
  name: string;
  sourceDir: string;
  solutionFile: string;
  testFile: string;
}

export interface PreparedExercise {
  spec: ExerciseSpec;
  workDir: string;
  savedTestPath: string;
  savedTestContent: string;
  instructions: string;
  testCommand: string;
}

export interface PrepareOpts {
  tmpRoot?: string;
}

export function testCommandForLang(lang: PolyLang): string {
  return lang === "javascript" ? "bun test" : "python -m pytest -q";
}

export function readInstructions(exerciseDir: string): string {
  const main = readFileSync(join(exerciseDir, ".docs", "instructions.md"), "utf8");
  const appendPath = join(exerciseDir, ".docs", "instructions.append.md");
  if (existsSync(appendPath)) return `${main}\n${readFileSync(appendPath, "utf8")}`;
  return main;
}

export function loadSubset(subsetPath: string): Record<PolyLang, string[]> {
  return JSON.parse(readFileSync(subsetPath, "utf8")) as Record<PolyLang, string[]>;
}

export function resolveExercises(sourceDir: string, subset: Record<string, string[]>): ExerciseSpec[] {
  const out: ExerciseSpec[] = [];
  for (const lang of Object.keys(subset).sort()) {
    for (const name of subset[lang]!) {
      const dir = join(sourceDir, lang, "exercises", "practice", name);
      const config = JSON.parse(readFileSync(join(dir, ".meta", "config.json"), "utf8")) as {
        files: { solution: string[]; test: string[] };
      };
      out.push({
        lang: lang as PolyLang,
        name,
        sourceDir: dir,
        solutionFile: config.files.solution[0]!,
        testFile: config.files.test[0]!,
      });
    }
  }
  return out;
}

function copyTreeFiltered(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src)) {
    if (entry === ".meta" || entry === ".docs") continue;
    const from = join(src, entry);
    const to = join(dest, entry);
    if (statSync(from).isDirectory()) copyTreeFiltered(from, to);
    else cpSync(from, to);
  }
}

function unskipJsTests(content: string): string {
  return content.replace(/\bxtest\(/g, "test(").replace(/\bxit\(/g, "it(");
}

function rewriteJsPackageJson(workDir: string): void {
  const path = join(workDir, "package.json");
  let pkg: Record<string, unknown> = { name: "koichi-poly", private: true };
  if (existsSync(path)) pkg = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  pkg["scripts"] = { test: "bun test" };
  delete pkg["devDependencies"];
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
}

export function prepareExercise(sourceDir: string, spec: ExerciseSpec, opts: PrepareOpts = {}): PreparedExercise {
  const tmpBase = opts.tmpRoot ?? tmpdir();
  const workDir = mkdtempSync(join(tmpBase, "koichi-poly-"));
  try {
    copyTreeFiltered(spec.sourceDir, workDir);
  } catch (err) {
    rmSync(workDir, { recursive: true, force: true });
    throw err;
  }
  for (const junk of [".eslintrc", ".npmrc", "babel.config.js"]) {
    rmSync(join(workDir, junk), { force: true });
  }
  if (spec.lang === "javascript") {
    const testPath = join(workDir, spec.testFile);
    writeFileSync(testPath, unskipJsTests(readFileSync(testPath, "utf8")));
    rewriteJsPackageJson(workDir);
  }
  const savedDir = mkdtempSync(join(tmpBase, "koichi-poly-saved-"));
  const savedTestPath = join(savedDir, spec.testFile);
  const savedTestContent = readFileSync(join(workDir, spec.testFile), "utf8");
  writeFileSync(savedTestPath, savedTestContent);
  return {
    spec,
    workDir,
    savedTestPath,
    savedTestContent,
    instructions: readInstructions(spec.sourceDir),
    testCommand: testCommandForLang(spec.lang),
  };
}

export function buildTryPrompt(prep: PreparedExercise): string {
  return `${prep.instructions}\n\nImplement the solution in \`${prep.spec.solutionFile}\` in this directory. Don't change \`${prep.spec.testFile}\`. You can run the tests with \`${prep.testCommand}\`.`;
}

export function buildRetryPrompt(prep: PreparedExercise, testOutput: string): string {
  return `The tests still fail. Here is the output:\n${testOutput.slice(-4000)}\nFix \`${prep.spec.solutionFile}\` so all tests pass. Don't change \`${prep.spec.testFile}\`.`;
}
