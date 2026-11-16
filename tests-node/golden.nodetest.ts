// Node leg (M0.1b): runs every golden scenario and pre-M0 paused-run fixture through the
// node:sqlite backend and asserts the same pinned results as the Bun suite (tests/golden.test.ts).
// Run: bun run test:node  (node --test "tests-node/*.nodetest.ts"; Node >= 24 strips types)
import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog } from "../src/core/event-log.ts";
import { SQLITE_RUNTIME } from "../src/core/sqlite.ts";
import { FIXTURES, GOLDEN, resumeFixture, seedProject, type NormEvent, type ScenarioResult } from "../tests/golden/scenarios.ts";

const here = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(readFileSync(join(here, "..", "tests", "golden", "sequences.json"), "utf8")) as {
  scenarios: Record<string, ScenarioResult>;
};
const FIXTURE_DIR = join(here, "..", "tests", "fixtures", "pre-m0");

test("runs on the node:sqlite backend", () => {
  assert.equal(SQLITE_RUNTIME, "node");
});

test("golden and fixture sets match the Bun suite", () => {
  assert.deepEqual(GOLDEN.map((s) => s.name).sort(), Object.keys(golden.scenarios).sort());
  assert.deepEqual(FIXTURES.map((f) => f.name).sort(), readdirSync(FIXTURE_DIR).sort());
});

for (const sc of GOLDEN) {
  test(`golden: ${sc.name}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `lma-node-golden-${sc.name}-`));
    const root = join(dir, "proj");
    const stateDir = join(dir, "state");
    seedProject(root);
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(join(dir, "runs.db"));
    try {
      const res = await sc.run({ db, root, stateDir });
      assert.deepEqual(res.statuses, golden.scenarios[sc.name]!.statuses);
      assert.deepEqual(res.runs, golden.scenarios[sc.name]!.runs);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const fx of FIXTURES) {
  test(`fixture: ${fx.name}`, async () => {
    const meta = JSON.parse(readFileSync(join(FIXTURE_DIR, fx.name, "meta.json"), "utf8")) as {
      expected: { status: string; events: NormEvent[] };
    };
    const copy = mkdtempSync(join(tmpdir(), `lma-node-fx-${fx.name}-`));
    cpSync(join(FIXTURE_DIR, fx.name), copy, { recursive: true, preserveTimestamps: true });
    const db = openLog(join(copy, "runs.db"));
    try {
      const got = await resumeFixture({ db, root: join(copy, "proj"), stateDir: join(copy, "state") }, fx);
      assert.equal(got.status, meta.expected.status);
      assert.deepEqual(got.events, meta.expected.events);
    } finally {
      db.close();
      rmSync(copy, { recursive: true, force: true });
    }
  });
}
