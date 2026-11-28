import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readBytes } from "../util.ts";

const EXPECTED = "apple\nbanana\ncherry\ndate\nelderberry\nfig\ngrape\n";

export default function check(ctx: CheckCtx): CheckResult {
  const bytes = readBytes(join(ctx.dir, "merged.txt"));
  if (bytes === null) return { pass: false, notes: ["merged.txt missing"] };
  const text = bytes.toString("utf8");
  if (text.includes("\r")) return { pass: false, notes: ["merged.txt has CR line endings"] };
  if (text === EXPECTED) return { pass: true, notes: ["merged.txt matches"] };
  return { pass: false, notes: [`merged.txt wrong: ${text.slice(0, 160)}`] };
}
