/**
 * Captures the #3b deep golden record (tests/golden/deep.ts) for every GOLDEN scenario.
 * Run ONLY against code whose behavior is meant to be pinned.
 *
 *   bun scripts/capture-golden-deep.ts
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { deepRecord } from "../tests/golden/deep.ts";
import { GOLDEN, seedProject } from "../tests/golden/scenarios.ts";

const HARNESS = join(import.meta.dir, "..");
const OUT = join(HARNESS, "tests", "golden", "deep.json");
// Inside the repo (gitignored): the OS temp path holds the user's home directory.
const BUILD_DIR = join(HARNESS, ".capture-tmp");

const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: HARNESS, encoding: "utf8" }).trim();
const dirty = execFileSync("git", ["status", "--porcelain", "--", "src"], { cwd: HARNESS, encoding: "utf8" }).trim();
if (dirty) throw new Error(`src/ has uncommitted changes; capture must come from a committed tree:\n${dirty}`);

rmSync(BUILD_DIR, { recursive: true, force: true });
mkdirSync(BUILD_DIR, { recursive: true });
const scenarios: Record<string, unknown> = {};
for (const sc of GOLDEN) {
  const dir = mkdtempSync(join(BUILD_DIR, `${sc.name}-`));
  const root = join(dir, "proj");
  const stateDir = join(dir, "state");
  seedProject(root);
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(join(dir, "runs.db"));
  try {
    const rec = await deepRecord(sc, { db, root, stateDir });
    if (JSON.stringify(rec.outcomes.map((o) => o.status)) !== JSON.stringify(sc.expect.map((s) => s.replace(/^failed:.*/, "failed")))) {
      throw new Error(`${sc.name}: outcomes ${JSON.stringify(rec.outcomes.map((o) => o.status))} != expected ${JSON.stringify(sc.expect)}`);
    }
    scenarios[sc.name] = rec;
    console.log(`deep ${sc.name}: ${Object.keys(rec.disk).length} files`);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
rmSync(BUILD_DIR, { recursive: true, force: true });
writeFileSync(OUT, JSON.stringify({ capturedFrom: commit, note: "see tests/golden/deep.ts", scenarios }, null, 1) + "\n");
