// Run only against code whose behavior is meant to be pinned.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { FIXTURES, GOLDEN, resumeFixture, seedProject, type ScenarioCtx } from "../tests/golden/scenarios.ts";

const HARNESS = join(import.meta.dir, "..");
const GOLDEN_FILE = join(HARNESS, "tests", "golden", "sequences.json");
const FIXTURE_DIR = join(HARNESS, "tests", "fixtures", "pre-m0");

// Build inside the repo (gitignored), not the OS temp dir: pause snapshots record absolute paths,
// and the OS temp path contains the user's home directory, which must not land in committed fixtures.
const BUILD_DIR = join(HARNESS, ".capture-tmp");
rmSync(BUILD_DIR, { recursive: true, force: true });
mkdirSync(BUILD_DIR, { recursive: true });

function scratch(tag: string): { dir: string; ctx: ScenarioCtx } {
  const dir = mkdtempSync(join(BUILD_DIR, `${tag}-`));
  const root = join(dir, "proj");
  const stateDir = join(dir, "state");
  seedProject(root);
  mkdirSync(stateDir, { recursive: true });
  return { dir, ctx: { db: openLog(join(dir, "runs.db")), root, stateDir } };
}

const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: HARNESS, encoding: "utf8" }).trim();
const dirty = execFileSync("git", ["status", "--porcelain", "--", "src"], { cwd: HARNESS, encoding: "utf8" }).trim();
if (dirty) throw new Error(`src/ has uncommitted changes; capture must come from a committed tree:\n${dirty}`);

// --add: append scenarios missing from sequences.json; never touch existing entries or fixtures.
const ADD_ONLY = process.argv.includes("--add");
const existing = ADD_ONLY
  ? (JSON.parse(readFileSync(GOLDEN_FILE, "utf8")) as { capturedFrom: string; scenarios: Record<string, unknown> })
  : null;

const scenarios: Record<string, unknown> = { ...(existing?.scenarios ?? {}) };
for (const sc of GOLDEN) {
  if (existing && sc.name in existing.scenarios) continue;
  const { dir, ctx } = scratch(sc.name);
  try {
    const res = await sc.run(ctx);
    if (JSON.stringify(res.statuses) !== JSON.stringify(sc.expect)) {
      throw new Error(`${sc.name}: statuses ${JSON.stringify(res.statuses)} != expected ${JSON.stringify(sc.expect)}`);
    }
    scenarios[sc.name] = res;
    console.log(`golden ${sc.name}: ${res.statuses.join(" -> ")} (${Object.values(res.runs).reduce((n, r) => n + r.length, 0)} events)`);
  } finally {
    ctx.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
mkdirSync(join(HARNESS, "tests", "golden"), { recursive: true });
const capturedFrom = existing ? `${existing.capturedFrom}; additions from ${commit}` : commit;
writeFileSync(GOLDEN_FILE, JSON.stringify({ capturedFrom, note: "normalized [kind, actor, parentKind]; see tests/golden/scenarios.ts", scenarios }, null, 1) + "\n");

// Existing fixtures are states paused by older code; recapturing them would lose the old-format resume coverage.
// Only their expected resume is refreshed. Delete a fixture's directory on purpose to recapture it.
for (const fx of ADD_ONLY ? [] : FIXTURES) {
  const dest = join(FIXTURE_DIR, fx.name);
  const metaPath = join(dest, "meta.json");
  let meta: Record<string, unknown>;
  if (existsSync(metaPath)) {
    meta = { ...(JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>), expectedFrom: commit };
  } else {
    const { dir, ctx } = scratch(fx.name);
    const out = await fx.pause(ctx);
    ctx.db.close();
    if (out.status !== "paused" || out.pauseReason !== fx.expectPause) {
      throw new Error(`${fx.name}: expected paused:${fx.expectPause}, got ${out.status}:${out.pauseReason}`);
    }
    mkdirSync(dest, { recursive: true });
    for (const part of ["runs.db", "state", "proj"]) cpSync(join(dir, part), join(dest, part), { recursive: true, preserveTimestamps: true });
    rmSync(dir, { recursive: true, force: true });
    meta = { capturedFrom: commit, runId: fx.runId, pausedAt: fx.expectPause };
  }

  const copy = mkdtempSync(join(tmpdir(), `lma-fx-${fx.name}-`));
  cpSync(dest, copy, { recursive: true, preserveTimestamps: true });
  const db = openLog(join(copy, "runs.db"));
  try {
    const expected = await resumeFixture({ db, root: join(copy, "proj"), stateDir: join(copy, "state") }, fx);
    writeFileSync(metaPath, JSON.stringify({ ...meta, expected }, null, 1) + "\n");
    console.log(`fixture ${fx.name}: paused:${fx.expectPause} -> resume ${expected.status}`);
  } finally {
    db.close();
    rmSync(copy, { recursive: true, force: true });
  }
}
rmSync(BUILD_DIR, { recursive: true, force: true });
