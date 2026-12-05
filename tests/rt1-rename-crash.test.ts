import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyJournal } from "../src/core/store/restore-apply.ts";
import { listJournals, newJournalId, writeJournal, type RestoreJournal } from "../src/core/store/restore-journal.ts";
import { isCaseInsensitiveRoot } from "../src/core/store/restore-paths.ts";
import { planRestore } from "../src/core/store/restore-plan.ts";
import { recoverJournal } from "../src/core/store/restore-recover.ts";
import { cleanup, scratch, tree } from "./torture/fixtures.ts";

afterAll(cleanup);

function setup(name: string) {
  const s = scratch(name);
  writeFileSync(join(s.root, "OLD"), "before bytes");
  const nowTree = tree(s);
  unlinkSync(join(s.root, "OLD"));
  writeFileSync(join(s.root, "old"), "after bytes, longer");
  const targetTree = tree(s);
  unlinkSync(join(s.root, "old"));
  writeFileSync(join(s.root, "OLD"), "before bytes");
  const plan = planRestore(s.stateDir, nowTree, targetTree, { caseInsensitive: true });
  const j: RestoreJournal = {
    v: 1,
    id: newJournalId(),
    runId: "run-rt1-173",
    rootReal: s.root,
    caseInsensitive: true,
    preRestoreTree: nowTree,
    targetTree,
    ops: plan.ops,
    state: "prepared",
    createdAtMs: Date.now(),
  };
  writeJournal(s.stateDir, j);
  return { s, j };
}

describe.skipIf(!isCaseInsensitiveRoot(scratch("rt1-173-probe").root))("#173: a case-only rename that also changes content", () => {
  test("is planned as one rename op", () => {
    const { j } = setup("rt1-173-plan");
    expect(j.ops.map((o) => o.kind)).toEqual(["rename"]);
  });

  for (const landed of [false, true]) {
    test(`a crash ${landed ? "right after" : "right before"} the one filesystem rename recovers to exactly before or after`, () => {
      const { s, j } = setup(`rt1-173-${landed}`);
      const rename = ((a: string, b: string) => {
        if (landed) renameSync(a, b);
        throw new Error("simulated crash");
      }) as typeof renameSync;
      expect(() => applyJournal(s.stateDir, { ...j }, { fsOps: { rename }, retry: { attempts: 1, baseMs: 1 } })).toThrow("simulated crash");
      const outcome = recoverJournal(s.stateDir, listJournals(s.stateDir)[0]!);
      expect(outcome.action).not.toBe("conflict");
      const names = readdirSync(s.root);
      const before = names.length === 1 && names[0] === "OLD" && readFileSync(join(s.root, "OLD"), "utf8") === "before bytes";
      const after = names.length === 1 && names[0] === "old" && readFileSync(join(s.root, "old"), "utf8") === "after bytes, longer";
      expect({ names, ok: before || after }).toEqual({ names, ok: true });
      expect(existsSync(join(s.root, "OLD")) || existsSync(join(s.root, "old"))).toBe(true);
    });
  }
});
