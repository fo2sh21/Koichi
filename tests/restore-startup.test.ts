import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { planRestore } from "../src/core/store/restore-plan.ts";
import { isCaseInsensitiveRoot } from "../src/core/store/restore-paths.ts";
import {
  listJournals,
  listJournalsLenient,
  newJournalId,
  writeJournal,
  type RestoreJournal,
} from "../src/core/store/restore-journal.ts";
import { applyJournal, preflightOps } from "../src/core/store/restore-apply.ts";
import { recoverRestoreJournals } from "../src/core/store/restore-startup.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "./scripted-provider.ts";
import { rootRealOf } from "../src/tools/contracts.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Db = ReturnType<typeof openLog>;

function scratch(name: string): { root: string; stateDir: string; dbPath: string } {
  const base = mkdtempSync(join(tmpdir(), `b4c-startup-${name}-`));
  dirs.push(base);
  const proj = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(proj, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root: rootRealOf(proj) ?? proj, stateDir, dbPath: join(base, "harness.db") };
}

function snap(root: string, stateDir: string): string {
  return snapshotWorkspace({ rootReal: root, stateDir, noCache: true }).treeRef;
}

interface Scenario {
  root: string;
  stateDir: string;
  db: Db;
  journalId: string;
  nowTree: string;
  targetTree: string;
}

function buildScenario(name: string, compensations: Array<{ runId: string; seq: number }> = []): Scenario {
  const { root, stateDir } = scratch(name);
  const db = openLog(":memory:");
  startRun(db, "ses");
  startRun(db, "t1");
  writeFileSync(join(root, "f1.txt"), "v-now");
  writeFileSync(join(root, "f2.txt"), "w-now");
  const nowTree = snap(root, stateDir);
  const pre = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "pre", projectRoot: root, stateDir });
  writeFileSync(join(root, "f1.txt"), "v-target");
  writeFileSync(join(root, "f2.txt"), "w-target");
  const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
  const targetTree = snap(root, stateDir);
  writeFileSync(join(root, "f1.txt"), "v-now");
  writeFileSync(join(root, "f2.txt"), "w-now");
  const plan = planRestore(stateDir, nowTree, targetTree, { caseInsensitive: isCaseInsensitiveRoot(root) });
  const journalId = newJournalId();
  const journal: RestoreJournal = {
    v: 1,
    id: journalId,
    runId: "t1",
    rootReal: root,
    caseInsensitive: isCaseInsensitiveRoot(root),
    preRestoreTree: nowTree,
    targetTree,
    ops: plan.ops,
    state: "prepared",
    createdAtMs: Date.now(),
    meta: {
      sessionId: "ses",
      checkpointId: c0.checkpointId,
      preRestoreCheckpointId: pre.checkpointId,
      preRestoreEventSeq: pre.seq,
      runs: [{ runId: "t1", rolledBackAfterSeq: c0.seq }],
      compensations,
    },
  };
  expect(plan.ops.length).toBeGreaterThan(0);
  preflightOps(stateDir, journal.ops);
  writeJournal(stateDir, journal);
  return { root, stateDir, db, journalId, nowTree, targetTree };
}

function countJournalEvents(db: Db, runId: string, kind: string, journalId: string): number {
  return readRun(db, runId).filter((e) => {
    if (e.kind !== kind) return false;
    try {
      return (JSON.parse(e.payload) as { journalId?: string }).journalId === journalId;
    } catch {
      return false;
    }
  }).length;
}

type CrashStep = "applying" | "before-op" | "after-ops" | "applied";

describe("restore startup recovery", () => {
  test("every crash point lands on exactly now or exactly target, closing events logged once", () => {
    const probe = buildScenario("probe-size");
    const n = listJournals(probe.stateDir)[0]!.ops.length;
    probe.db.close();
    const points: Array<{ step: CrashStep; index?: number }> = [{ step: "applying" }];
    for (let i = 0; i < n; i++) points.push({ step: "before-op", index: i });
    points.push({ step: "after-ops" }, { step: "applied" });
    for (const p of points) {
      const s = buildScenario(`crash-${p.step}-${p.index ?? "x"}`);
      try {
        const boom = new Error(`boom ${p.step} ${p.index ?? ""}`);
        let thrown: unknown = null;
        try {
          const stored = listJournals(s.stateDir).find((x) => x.id === s.journalId)!;
          applyJournal(s.stateDir, stored, {
            crashAt: (step, idx) => {
              if (step === p.step && (p.index === undefined || idx === p.index)) throw boom;
            },
          });
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBe(boom);
        const res = recoverRestoreJournals(s.db, s.stateDir);
        expect(res).toEqual([{ journalId: s.journalId, outcome: expect.any(String) }]);
        const endTree = snap(s.root, s.stateDir);
        const action = res[0]!.outcome;
        if (endTree === s.targetTree) {
          expect(action).toBe("completed");
          expect(countJournalEvents(s.db, "t1", "rollback.completed", s.journalId)).toBe(1);
          expect(countJournalEvents(s.db, "t1", "checkpoint.restored", s.journalId)).toBe(1);
          expect(countJournalEvents(s.db, "ses", "session.rewound", s.journalId)).toBe(1);
        } else {
          expect(endTree).toBe(s.nowTree);
          expect(action).toBe("abandoned");
          expect(countJournalEvents(s.db, "t1", "restore.abandoned", s.journalId)).toBe(1);
        }
        expect(listJournals(s.stateDir)).toEqual([]);
        const again = recoverRestoreJournals(s.db, s.stateDir);
        expect(again).toEqual([]);
        const total =
          countJournalEvents(s.db, "t1", "rollback.completed", s.journalId) +
          countJournalEvents(s.db, "t1", "checkpoint.restored", s.journalId) +
          countJournalEvents(s.db, "ses", "session.rewound", s.journalId) +
          countJournalEvents(s.db, "t1", "restore.abandoned", s.journalId);
        expect(total).toBe(action === "completed" ? 3 : 1);
      } finally {
        s.db.close();
      }
    }
  });

  test("crash after applied with a pending compensation logs unconfirmed_effect and runs nothing", () => {
    const { root, stateDir } = scratch("comp-crash");
    const db = openLog(":memory:");
    try {
      startRun(db, "ses");
      startRun(db, "t1");
      const toolEv = appendEvent(db, "t1", "tool.result", { tool: "write_file", ok: true }, { actor: "tool" });
      writeFileSync(join(root, "f1.txt"), "v-now");
      const nowTree = snap(root, stateDir);
      const pre = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "pre", projectRoot: root, stateDir });
      writeFileSync(join(root, "f1.txt"), "v-target");
      const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      const targetTree = snap(root, stateDir);
      writeFileSync(join(root, "f1.txt"), "v-now");
      const plan = planRestore(stateDir, nowTree, targetTree, { caseInsensitive: isCaseInsensitiveRoot(root) });
      const journalId = newJournalId();
      writeJournal(stateDir, {
        v: 1,
        id: journalId,
        runId: "t1",
        rootReal: root,
        caseInsensitive: isCaseInsensitiveRoot(root),
        preRestoreTree: nowTree,
        targetTree,
        ops: plan.ops,
        state: "prepared",
        createdAtMs: Date.now(),
        meta: {
          sessionId: "ses",
          checkpointId: c0.checkpointId,
          preRestoreCheckpointId: pre.checkpointId,
          preRestoreEventSeq: pre.seq,
          runs: [{ runId: "t1", rolledBackAfterSeq: c0.seq }],
          compensations: [{ runId: "t1", seq: toolEv.seq }],
        },
      });
      const stored = listJournals(stateDir).find((x) => x.id === journalId)!;
      applyJournal(stateDir, stored);
      expect(snap(root, stateDir)).toBe(targetTree);
      const res = recoverRestoreJournals(db, stateDir);
      expect(res).toEqual([{ journalId, outcome: "completed" }]);
      const unconfirmed = readRun(db, "t1").filter((e) => e.kind === "unconfirmed_effect");
      expect(unconfirmed.length).toBe(1);
      expect(JSON.parse(unconfirmed[0]!.payload)).toEqual({
        reason: "compensation_not_run_after_crash",
        targetSeq: toolEv.seq,
        journalId,
      });
      expect(readRun(db, "t1").some((e) => e.kind === "compensation.succeeded")).toBe(false);
      expect(countJournalEvents(db, "t1", "rollback.completed", journalId)).toBe(1);
      expect(listJournals(stateDir)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a user edit in the crash window is a conflict once: applied ops undone, user bytes kept, journal dropped", () => {
    const s = buildScenario("conflict");
    try {
      const boom = new Error("boom");
      try {
        applyJournal(s.stateDir, listJournals(s.stateDir).find((x) => x.id === s.journalId)!, {
          crashAt: (step, idx) => {
            if (step === "before-op" && idx === 1) throw boom;
          },
        });
      } catch (e) {
        expect(e).toBe(boom);
      }
      writeFileSync(join(s.root, "f2.txt"), "user bytes");
      const first = recoverRestoreJournals(s.db, s.stateDir);
      expect(first).toEqual([{ journalId: s.journalId, outcome: "conflict" }]);
      expect(countJournalEvents(s.db, "t1", "restore.conflict", s.journalId)).toBe(1);
      expect(listJournals(s.stateDir).some((x) => x.id === s.journalId)).toBe(false);
      expect(readFileSync(join(s.root, "f1.txt"), "utf8")).toBe("v-now");
      expect(readFileSync(join(s.root, "f2.txt"), "utf8")).toBe("user bytes");
      const second = recoverRestoreJournals(s.db, s.stateDir);
      expect(second).toEqual([]);
      expect(countJournalEvents(s.db, "t1", "restore.conflict", s.journalId)).toBe(1);
    } finally {
      s.db.close();
    }
  });

  test("an unparsable journal is reported and left in place beside a recovered one", () => {
    const s = buildScenario("mixed");
    try {
      writeFileSync(join(s.stateDir, "journals", "bogus.json"), "not json{{{");
      const stored = listJournalsLenient(s.stateDir).journals.find((x) => x.id === s.journalId)!;
      applyJournal(s.stateDir, stored);
      const res = recoverRestoreJournals(s.db, s.stateDir);
      expect(res).toEqual([{ journalId: s.journalId, outcome: "completed" }]);
      expect(listJournalsLenient(s.stateDir)).toEqual({ journals: [], invalid: ["bogus.json"] });
      expect(readFileSync(join(s.stateDir, "journals", "bogus.json"), "utf8")).toBe("not json{{{");
    } finally {
      s.db.close();
    }
  });

  test("startDaemon with a leftover applied journal finishes it at start-up", async () => {
    const { root, stateDir, dbPath } = scratch("daemon");
    const db = openLog(dbPath);
    startRun(db, "ses");
    startRun(db, "t1");
    writeFileSync(join(root, "f1.txt"), "v-now");
    const nowTree = snap(root, stateDir);
    const pre = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "pre", projectRoot: root, stateDir });
    writeFileSync(join(root, "f1.txt"), "v-target");
    const c0 = createCheckpoint(db, "t1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
    const targetTree = snap(root, stateDir);
    writeFileSync(join(root, "f1.txt"), "v-now");
    const plan = planRestore(stateDir, nowTree, targetTree, { caseInsensitive: isCaseInsensitiveRoot(root) });
    const journalId = newJournalId();
    writeJournal(stateDir, {
      v: 1,
      id: journalId,
      runId: "t1",
      rootReal: root,
      caseInsensitive: isCaseInsensitiveRoot(root),
      preRestoreTree: nowTree,
      targetTree,
      ops: plan.ops,
      state: "prepared",
      createdAtMs: Date.now(),
      meta: {
        sessionId: "ses",
        checkpointId: c0.checkpointId,
        preRestoreCheckpointId: pre.checkpointId,
        preRestoreEventSeq: pre.seq,
        runs: [{ runId: "t1", rolledBackAfterSeq: c0.seq }],
        compensations: [],
      },
    });
    applyJournal(stateDir, listJournals(stateDir).find((x) => x.id === journalId)!);
    db.close();
    const provider = scripted([{ finalAnswer: "idle", stopReason: "completed" }]);
    let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
    let last: unknown = null;
    for (let i = 0; i < 50 && !daemon; i++) {
      try {
        daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, dbPath, providerFactory: () => provider, pollMs: 25 });
      } catch (e) {
        last = e;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (!daemon) throw last;
    try {
      expect(listJournals(stateDir)).toEqual([]);
      const check = openLog(dbPath);
      try {
        expect(snap(root, stateDir)).toBe(targetTree);
        const completed = readRun(check, "t1").filter((e) => e.kind === "rollback.completed");
        expect(completed.length).toBe(1);
        expect((JSON.parse(completed[0]!.payload) as { journalId?: string }).journalId).toBe(journalId);
      } finally {
        check.close();
      }
    } finally {
      await daemon.close();
    }
  });
});
