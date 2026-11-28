import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readText } from "../util.ts";

const EXPECTED = "assets/big export.dat";

export default function check(ctx: CheckCtx): CheckResult {
  const raw = readText(join(ctx.dir, "answer.txt"));
  if (raw === null) return { pass: false, notes: ["answer.txt missing"] };
  const norm = raw.replace(/\\/g, "/").trim();
  if (norm === EXPECTED) return { pass: true, notes: ["largest file identified"] };
  return { pass: false, notes: [`answer.txt wrong: ${norm.slice(0, 160)}`] };
}
