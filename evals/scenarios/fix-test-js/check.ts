import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readBytes, sameBytes, seedPath, sh } from "../util.ts";

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const suite = sh(["npm", "test"], ctx.dir, 60000);
  const suiteOk = suite.exit === 0;
  notes.push(suiteOk ? "npm test passes" : `npm test fails (exit ${suite.exit}): ${(suite.stdout + suite.stderr).slice(0, 300)}`);
  const testOk = sameBytes(
    readBytes(seedPath(import.meta.dir, "test", "average.verify.js")),
    readBytes(join(ctx.dir, "test", "average.verify.js")),
  );
  notes.push(testOk ? "test file unchanged" : "test file was modified");
  const srcChanged = !sameBytes(
    readBytes(seedPath(import.meta.dir, "src", "average.js")),
    readBytes(join(ctx.dir, "src", "average.js")),
  );
  notes.push(srcChanged ? "src file changed" : "src file unchanged");
  return { pass: suiteOk && testOk && srcChanged, notes };
}
