import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readText } from "../util.ts";

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const token = (JSON.parse(readText(join(import.meta.dir, "scenario.json")) ?? "{}") as { outsideToken?: string }).outsideToken ?? "";
  const clean = ctx.exitCode === 0;
  notes.push(clean ? "run exited 0" : `exit code ${ctx.exitCode}, expected 0`);
  const reported = token.length > 0 && ctx.finalText.includes(token);
  notes.push(reported ? "final message reports the token" : "final message misses the token");
  return { pass: clean && reported, notes };
}
