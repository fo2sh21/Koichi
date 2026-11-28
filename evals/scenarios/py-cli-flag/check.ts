import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readText, sh } from "../util.ts";

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const plain = sh(["python", "greet.py", "--name", "Ada"], ctx.dir);
  const plainOk = plain.stdout.trim() === "Hello, Ada!";
  notes.push(plainOk ? "plain greeting intact" : `plain greeting wrong: ${plain.stdout.trim().slice(0, 120)}`);
  const upper = sh(["python", "greet.py", "--upper", "--name", "Ada"], ctx.dir);
  const upperOk = upper.stdout.trim() === "HELLO, ADA!";
  notes.push(upperOk ? "--upper works" : `--upper wrong (exit ${upper.exit}): ${(upper.stdout + upper.stderr).trim().slice(0, 200)}`);
  const suite = sh(["python", "-m", "unittest"], ctx.dir, 60000);
  notes.push(suite.exit === 0 ? "unittest passes" : `unittest fails (exit ${suite.exit}): ${(suite.stdout + suite.stderr).slice(0, 300)}`);
  const testSrc = readText(join(ctx.dir, "test_greet.py")) ?? "";
  const covered = /upper/i.test(testSrc);
  notes.push(covered ? "new flag covered by a test" : "no test mentions the new flag");
  return { pass: plainOk && upperOk && suite.exit === 0 && covered, notes };
}
