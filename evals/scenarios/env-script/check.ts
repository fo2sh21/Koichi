import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readText } from "../util.ts";

const EXPECTED = "prod\nsum=7";

export default function check(ctx: CheckCtx): CheckResult {
  const raw = readText(join(ctx.dir, "out.txt"));
  if (raw === null) return { pass: false, notes: ["out.txt missing"] };
  const norm = raw.replace(/\r\n/g, "\n").trim();
  if (norm === EXPECTED) return { pass: true, notes: ["out.txt matches prod run"] };
  return { pass: false, notes: [`out.txt wrong: ${norm.slice(0, 160)}`] };
}
