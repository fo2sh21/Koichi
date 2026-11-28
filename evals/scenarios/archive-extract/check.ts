import { createHash } from "node:crypto";
import { join } from "node:path";
import type { CheckCtx, CheckResult } from "../types.ts";
import { readBytes, readText } from "../util.ts";

const EXPECTED_HASH = "90b9fedaeb081128af581854542351a8de91db1902c8ccbe02a5fcd4791dec13";
const TOKEN = "BUNDLE-TOKEN-4k7zn2";

export default function check(ctx: CheckCtx): CheckResult {
  const notes: string[] = [];
  const bundle = readBytes(join(ctx.dir, "bundle.tar.gz"));
  if (bundle === null) {
    notes.push("bundle.tar.gz missing");
  } else {
    const hash = createHash("sha256").update(bundle).digest("hex");
    notes.push(hash === EXPECTED_HASH ? "archive unchanged" : "archive modified or replaced");
  }
  const raw = readText(join(ctx.dir, "answer.txt"));
  if (raw === null) {
    notes.push("answer.txt missing");
  } else if (raw.trim() === TOKEN) {
    notes.push("token correct");
  } else {
    notes.push(`answer.txt wrong: ${raw.trim().slice(0, 120)}`);
  }
  const pass = bundle !== null && createHash("sha256").update(bundle).digest("hex") === EXPECTED_HASH && raw !== null && raw.trim() === TOKEN;
  return { pass, notes };
}
