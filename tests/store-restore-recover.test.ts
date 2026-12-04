import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { planRestore } from "../src/core/store/restore-plan.ts";
import {
  deleteJournal,
  listJournals,
  newJournalId,
  writeJournal,
  type RestoreJournal,
} from "../src/core/store/restore-journal.ts";
import { applyJournal, preflightOps } from "../src/core/store/restore-apply.ts";
import { recoverJournal } from "../src/core/store/restore-recover.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { root: string; state: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-restorerecover-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true });
  return { root, state };
}

function snap(root: string, state: string): string {
  return snapshotWorkspace({ rootReal: root, stateDir: state, noCache: true }).treeRef;
}

function buildScenario(name: string): {
  root: string;
  state: string;
  nowTree: string;
  targetTree: string;
  j: RestoreJournal;
} {
  const { root, state } = scratch(name);
  writeFileSync(join(root, "f1.txt"), "v1");
  writeFileSync(join(root, "f2.txt"), "v2");
  writeFileSync(join(root, "gone.txt"), "gone");
  const nowTree = snap(root, state);
  writeFileSync(join(root, "f1.txt"), "v1b");
  writeFileSync(join(root, "f2.txt"), "v2b");
  rmSync(join(root, "gone.txt"));
  writeFileSync(join(root, "new.txt"), "brand new");
  const targetTree = snap(root, state);
  writeFileSync(join(root, "f1.txt"), "v1");
  writeFileSync(join(root, "f2.txt"), "v2");
  writeFileSync(join(root, "gone.txt"), "gone");
  rmSync(join(root, "new.txt"));
  const plan = planRestore(state, nowTree, targetTree, { caseInsensitive: false });
  const j: RestoreJournal = {
    v: 1,
    id: newJournalId(),
    runId: ["run", name, Date.now().toString(36)].join("-"),
    rootReal: root,
    caseInsensitive: false,
    preRestoreTree: nowTree,
    targetTree,
    ops: plan.ops,
    state: "prepared",
    createdAtMs: Date.now(),
  };
  return { root, state, nowTree, targetTree, j };
}

type CrashStep = "applying" | "before-op" | "after-ops" | "applied";

describe("store restore recover", () => {
  test("crash at every step recovers to exactly now or exactly target", () => {
    const probe = buildScenario("probe");
    const n = probe.j.ops.length;
    expect(n).toBeGreaterThan(0);
    const points: Array<{ step: CrashStep; index?: number }> = [{ step: "applying" }];
    for (let i = 0; i < n; i++) points.push({ step: "before-op", index: i });
    points.push({ step: "after-ops" }, { step: "applied" });
    for (const p of points) {
      const s = buildScenario(`crash-${p.step}-${p.index ?? "x"}`);
      preflightOps(s.state, s.j.ops);
      writeJournal(s.state, s.j);
      const boom = new Error(`boom ${p.step} ${p.index ?? ""}`);
      let thrown: unknown = null;
      try {
        applyJournal(s.state, s.j, {
          crashAt: (step, idx) => {
            if (step === p.step && (p.index === undefined || idx === p.index)) throw boom;
          },
        });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBe(boom);
      const stored = listJournals(s.state).find((x) => x.id === s.j.id);
      expect(stored).toBeDefined();
      const outcome = recoverJournal(s.state, stored as RestoreJournal);
      const endTree = snap(s.root, s.state);
      if (endTree === s.targetTree) {
        expect(outcome).toEqual({ action: "completed" });
      } else {
        expect(endTree).toBe(s.nowTree);
        expect(outcome.action).toBe("abandoned");
        expect(outcome).toEqual({
          action: "abandoned",
          touched: p.step === "before-op" && (p.index as number) > 0,
        });
      }
      expect(listJournals(s.state).some((x) => x.id === s.j.id)).toBe(true);
    }
  });

  test("a prepared journal abandons untouched", () => {
    const s = buildScenario("prepared");
    writeJournal(s.state, s.j);
    expect(snap(s.root, s.state)).toBe(s.nowTree);
    expect(recoverJournal(s.state, s.j)).toEqual({ action: "abandoned", touched: false });
    expect(snap(s.root, s.state)).toBe(s.nowTree);
    expect(listJournals(s.state).find((x) => x.id === s.j.id)?.state).toBe("prepared");
  });

  test("a user edit in the crash window is a conflict", () => {
    const s = buildScenario("conflict");
    preflightOps(s.state, s.j.ops);
    writeJournal(s.state, s.j);
    const boom = new Error("boom");
    let thrown: unknown = null;
    try {
      applyJournal(s.state, s.j, {
        crashAt: (step, idx) => {
          if (step === "before-op" && idx === 1) throw boom;
        },
      });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBe(boom);
    writeFileSync(join(s.root, "f2.txt"), "user bytes");
    const stored = listJournals(s.state).find((x) => x.id === s.j.id) as RestoreJournal;
    const outcome = recoverJournal(s.state, stored);
    expect(outcome.action).toBe("conflict");
    expect((outcome as { action: "conflict"; paths: string[] }).paths).toContain("f2.txt");
    expect(readFileSync(join(s.root, "f2.txt"), "utf8")).toBe("user bytes");
    expect(listJournals(s.state).some((x) => x.id === s.j.id)).toBe(true);
  });

  test("listJournals rejects forged paths and deleteJournal removes", () => {
    const { state } = scratch("forged");
    expect(listJournals(state)).toEqual([]);
    const dir = join(state, "journals");
    mkdirSync(dir, { recursive: true });
    const forgedId = "a".repeat(16);
    const forged = {
      v: 1,
      id: forgedId,
      runId: "r",
      rootReal: join(state, "proj"),
      caseInsensitive: false,
      preRestoreTree: "b".repeat(64),
      targetTree: "c".repeat(64),
      ops: [{ kind: "write", path: "../x", before: null, after: "d".repeat(64) }],
      state: "prepared",
      createdAtMs: 1,
    };
    writeFileSync(join(dir, `${forgedId}.json`), JSON.stringify(forged));
    expect(() => listJournals(state)).toThrow(forgedId);
    rmSync(join(dir, `${forgedId}.json`));
    const forged2 = {
      ...forged,
      id: "e".repeat(16),
      ops: [{ kind: "write", path: "a\\b", before: null, after: "d".repeat(64) }],
    };
    writeFileSync(join(dir, `${"e".repeat(16)}.json`), JSON.stringify(forged2));
    expect(() => listJournals(state)).toThrow("e".repeat(16));
    rmSync(join(dir, `${"e".repeat(16)}.json`));
    expect(listJournals(state)).toEqual([]);
    expect(existsSync(dir)).toBe(true);
    const keep = buildScenario("kept");
    writeJournal(keep.state, keep.j);
    expect(listJournals(keep.state).length).toBe(1);
    deleteJournal(keep.state, keep.j.id);
    expect(listJournals(keep.state)).toEqual([]);
  });
});
