import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PreparedExercise } from "./prepare.ts";

export interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface GradeHooks {
  spawn: (argv: string[], opts: { cwd?: string; timeoutMs: number }) => Promise<SpawnResult>;
}

export interface GradeOutcome {
  pass: boolean;
  exitCode: number;
  output: string;
  testChanged: boolean;
}

export function gradeTestArgv(lang: string, testFile: string): string[] {
  if (lang === "javascript") return ["bun", "test", `./${testFile}`];
  return ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", testFile];
}

export async function gradeExercise(prep: PreparedExercise, hooks: GradeHooks): Promise<GradeOutcome> {
  const workTestPath = join(prep.workDir, prep.spec.testFile);
  let current: string | null = null;
  try {
    current = readFileSync(workTestPath, "utf8");
  } catch {
    current = null;
  }
  const testChanged = current !== prep.savedTestContent;
  writeFileSync(workTestPath, prep.savedTestContent);
  const res = await hooks.spawn(gradeTestArgv(prep.spec.lang, prep.spec.testFile), { cwd: prep.workDir, timeoutMs: 120000 });
  const output = `${res.stdout}${res.stderr}`;
  return { pass: res.exitCode === 0, exitCode: res.exitCode, output, testChanged };
}
