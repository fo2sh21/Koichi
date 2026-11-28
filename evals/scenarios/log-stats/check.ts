import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readText } from "../util.ts";

const EXPECTED = "10.0.0.5 60\n192.168.1.20 45\n172.16.0.9 30";

export default function check(ctx: CheckCtx): CheckResult {
  const raw = readText(join(ctx.dir, "top_ips.txt"));
  if (raw === null) return { pass: false, notes: ["top_ips.txt missing"] };
  const norm = raw.replace(/\r\n/g, "\n").trim();
  if (norm === EXPECTED) return { pass: true, notes: ["top 3 IPs with counts match"] };
  return { pass: false, notes: [`top_ips.txt wrong: ${norm.slice(0, 160)}`] };
}
