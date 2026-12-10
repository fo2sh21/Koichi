import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GOLDEN_PATH, readGoldenText, replayAll, serializeGolden } from "../tests/m6f-replay.ts";

const write = process.argv.includes("--write");
const next = serializeGolden(await replayAll());
const prev = existsSync(GOLDEN_PATH) ? readGoldenText() : "";
if (next === prev) {
  console.log("m6f golden unchanged");
} else {
  const dir = mkdtempSync(join(tmpdir(), "m6f-regen-"));
  try {
    const before = join(dir, "golden.json");
    const after = join(dir, "now.json");
    writeFileSync(before, prev);
    writeFileSync(after, next);
    const diff = Bun.spawnSync(["git", "diff", "--no-index", "--no-color", "--", before, after], { stdout: "pipe" });
    console.log("m6f golden differs (a = golden, b = now):");
    console.log(diff.stdout.toString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  if (write) {
    writeFileSync(GOLDEN_PATH, next);
    console.log(`wrote ${GOLDEN_PATH}`);
  } else {
    console.log("rerun with --write to accept");
    process.exitCode = 1;
  }
}
