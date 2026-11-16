import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { deepRecord, type DeepRecord } from "./golden/deep.ts";
import { GOLDEN, seedProject } from "./golden/scenarios.ts";

// #3b: budgets, outcome state, payload fields and disk state per golden scenario (tests/golden/deep.ts).
const deep = JSON.parse(readFileSync(join(import.meta.dir, "golden", "deep.json"), "utf8")) as {
  scenarios: Record<string, DeepRecord>;
};

describe("golden deep record (#3b)", () => {
  test("every scenario has a deep record and vice versa", () => {
    expect(GOLDEN.map((s) => s.name).sort()).toEqual(Object.keys(deep.scenarios).sort());
  });

  for (const sc of GOLDEN) {
    test(sc.name, async () => {
      const dir = mkdtempSync(join(tmpdir(), `lma-deep-${sc.name}-`));
      const root = join(dir, "proj");
      const stateDir = join(dir, "state");
      seedProject(root);
      mkdirSync(stateDir, { recursive: true });
      const db = openLog(join(dir, "runs.db"));
      try {
        const rec = await deepRecord(sc, { db, root, stateDir });
        const want = deep.scenarios[sc.name]!;
        expect(rec.outcomes).toEqual(want.outcomes);
        expect(rec.budgets).toEqual(want.budgets);
        expect(rec.payloads).toEqual(want.payloads);
        expect(rec.disk).toEqual(want.disk);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
