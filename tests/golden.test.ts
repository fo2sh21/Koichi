import { describe, test, expect } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { FIXTURES, GOLDEN, resumeFixture, seedProject, type NormEvent, type ScenarioResult } from "./golden/scenarios.ts";

// M0 reference (m0.md §5, §6.2): captured from the pre-M0 code by scripts/capture-golden.ts.
// A failure here means the executor's observable behavior changed. Never regenerate to make it pass.

const golden = JSON.parse(readFileSync(join(import.meta.dir, "golden", "sequences.json"), "utf8")) as {
  scenarios: Record<string, ScenarioResult>;
};
const FIXTURE_DIR = join(import.meta.dir, "fixtures", "pre-m0");

describe("golden event sequences (pre-M0 reference)", () => {
  test("every scenario has a recorded reference and vice versa", () => {
    expect(GOLDEN.map((s) => s.name).sort()).toEqual(Object.keys(golden.scenarios).sort());
  });

  for (const sc of GOLDEN) {
    test(sc.name, async () => {
      const dir = mkdtempSync(join(tmpdir(), `lma-golden-${sc.name}-`));
      const root = join(dir, "proj");
      const stateDir = join(dir, "state");
      seedProject(root);
      mkdirSync(stateDir, { recursive: true });
      const db = openLog(join(dir, "runs.db"));
      try {
        const res = await sc.run({ db, root, stateDir });
        expect(res.statuses).toEqual(golden.scenarios[sc.name]!.statuses);
        expect(res.runs).toEqual(golden.scenarios[sc.name]!.runs);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("pre-M0 paused-run fixtures resume to the recorded outcome", () => {
  test("every fixture scenario has a captured fixture and vice versa", () => {
    expect(FIXTURES.map((f) => f.name).sort()).toEqual(readdirSync(FIXTURE_DIR).sort());
  });

  for (const fx of FIXTURES) {
    test(fx.name, async () => {
      const meta = JSON.parse(readFileSync(join(FIXTURE_DIR, fx.name, "meta.json"), "utf8")) as {
        runId: string;
        expected: { status: string; events: NormEvent[] };
      };
      // Resume a relocated copy so the committed fixture is never mutated.
      const copy = mkdtempSync(join(tmpdir(), `lma-fx-${fx.name}-`));
      cpSync(join(FIXTURE_DIR, fx.name), copy, { recursive: true, preserveTimestamps: true });
      const db = openLog(join(copy, "runs.db"));
      try {
        const got = await resumeFixture({ db, root: join(copy, "proj"), stateDir: join(copy, "state") }, fx);
        expect(got.status).toBe(meta.expected.status);
        expect(got.events).toEqual(meta.expected.events);
      } finally {
        db.close();
        rmSync(copy, { recursive: true, force: true });
      }
    });
  }
});
