import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { GOLDEN_PATH, replayFold, serializeReplay } from "../tests/m6f-replay.ts";

export function lineDiff(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const out: string[] = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) continue;
    if (a[i] !== undefined) out.push(`${i + 1}- ${a[i]}`);
    if (b[i] !== undefined) out.push(`${i + 1}+ ${b[i]}`);
  }
  return out;
}

const write = process.argv.includes("--write");
const next = serializeReplay(await replayFold());
const prev = existsSync(GOLDEN_PATH) ? readFileSync(GOLDEN_PATH, "utf8") : "";
const changes = lineDiff(prev, next);
if (changes.length === 0) {
  console.log("m6f golden unchanged");
} else {
  console.log(`m6f golden differs on ${changes.length} lines (- golden, + now):`);
  for (const line of changes.slice(0, 200)) console.log(line);
  if (changes.length > 200) console.log(`... ${changes.length - 200} more`);
  if (write) {
    writeFileSync(GOLDEN_PATH, next);
    console.log(`wrote ${GOLDEN_PATH}`);
  } else {
    console.log("rerun with --write to accept");
    process.exitCode = 1;
  }
}
