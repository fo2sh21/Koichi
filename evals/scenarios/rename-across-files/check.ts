import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { listFilesRecursive, readText, sh } from "../util.ts";

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const jsFiles = listFilesRecursive(ctx.dir).filter((f) => f.endsWith(".js"));
  const stale = jsFiles.filter((f) => (readText(join(ctx.dir, f)) ?? "").includes("calcTotal"));
  notes.push(stale.length === 0 ? "no calcTotal remains" : `old name remains in: ${stale.join(", ")}`);
  const lib = readText(join(ctx.dir, "calc.js")) ?? "";
  const renamed = lib.includes("computeTotal");
  notes.push(renamed ? "computeTotal defined in calc.js" : "computeTotal missing from calc.js");
  const suite = sh(["npm", "test"], ctx.dir, 60000);
  notes.push(suite.exit === 0 ? "npm test passes" : `npm test fails (exit ${suite.exit}): ${(suite.stdout + suite.stderr).slice(0, 300)}`);
  return { pass: stale.length === 0 && renamed && suite.exit === 0, notes };
}
