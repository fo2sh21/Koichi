import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { listTreeFiles } from "../src/core/store/diff.ts";
import { planRestore } from "../src/core/store/restore-plan.ts";
import { deleteJournal, newJournalId, writeJournal } from "../src/core/store/restore-journal.ts";
import { collectRoots } from "../src/core/store/gc-roots.ts";
import { runStoreGc } from "../src/core/store/gc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-gc-journal-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

describe("store GC with restore journals", () => {
  test("a live journal makes its trees and blobs roots and GC skips", () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "a.txt"), "target bytes");
    const targetTree = snapshotWorkspace({ rootReal: root, stateDir, noCache: true }).treeRef;
    writeFileSync(join(root, "a.txt"), "now bytes");
    writeFileSync(join(root, "b.txt"), "only now");
    const nowTree = snapshotWorkspace({ rootReal: root, stateDir, noCache: true }).treeRef;
    const id = newJournalId();
    writeJournal(stateDir, {
      v: 1,
      id,
      runId: "r1",
      rootReal: root,
      caseInsensitive: false,
      preRestoreTree: nowTree,
      targetTree,
      ops: planRestore(stateDir, nowTree, targetTree, { caseInsensitive: false }).ops,
      state: "prepared",
      createdAtMs: Date.now(),
    });
    const db = openLog(":memory:");
    try {
      const roots = collectRoots(db, stateDir);
      expect(roots.has(nowTree)).toBe(true);
      expect(roots.has(targetTree)).toBe(true);
      for (const tree of [nowTree, targetTree]) {
        for (const f of listTreeFiles(stateDir, tree)) expect(roots.has(f.hash)).toBe(true);
      }
      const report = runStoreGc(db, stateDir, { graceMs: 0 });
      expect(report.skipped).toBe("journal_live");
      expect(report.swept).toBe(0);
      expect(report.packsDeleted).toBe(0);
      deleteJournal(stateDir, id);
      expect(runStoreGc(db, stateDir, { graceMs: 0, dryRun: true }).skipped).toBeUndefined();
    } finally {
      db.close();
    }
  });
});
