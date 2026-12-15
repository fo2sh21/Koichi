import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint, type CheckpointManifest } from "../src/core/checkpoints.ts";
import { openLog, readRun, startRun, sweepOrphans } from "../src/core/event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../src/core/lease.ts";
import type { SqlDb } from "../src/core/sqlite.ts";
import { acquireRunProcessLock, isRunProcessLockAlive, readManifest, releaseRunProcessLock, sha256Hex } from "../src/core/state-dir.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph, type GraphManifestSpec } from "../src/graph/nodes.ts";

const scratchDirs: string[] = [];
afterAll(() => {
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { root: string; stateDir: string } {
  const base = join(tmpdir(), `lma-rt1-${process.pid}-${name}-${Date.now()}`);
  scratchDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function probeDb(db: SqlDb, match: RegExp, probe: (args: unknown[]) => void): SqlDb {
  return new Proxy(db, {
    get(t, p) {
      if (p === "query") {
        return (sql: string) => {
          const stmt = t.query(sql);
          if (!match.test(sql)) return stmt;
          return new Proxy(stmt, {
            get(st, k) {
              const v = Reflect.get(st, k) as unknown;
              if (k === "run") {
                return (...a: unknown[]) => {
                  probe(a);
                  return (v as (...x: unknown[]) => unknown).apply(st, a);
                };
              }
              return typeof v === "function" ? v.bind(st) : v;
            },
          });
        };
      }
      const v = Reflect.get(t, p) as unknown;
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

describe("#16 a live run is never sweepable", () => {
  test("runGraph holds the run lock before the run row exists", async () => {
    const { root, stateDir } = scratch("new");
    writeFileSync(join(root, "a.txt"), "x");
    const seen: boolean[] = [];
    const db = probeDb(openLog(":memory:"), /^INSERT INTO runs /, () => seen.push(isRunProcessLockAlive(stateDir, "new")));
    const out = await runGraph(db, "new", buildDirectGraph({ id: "d", tool: "read_file", args: { path: "a.txt" } }), {
      mode: "build",
      projectRoot: root,
      stateDir,
    });
    expect(out.status).toBe("succeeded");
    expect(seen).toEqual([true]);
    expect(isRunProcessLockAlive(stateDir, "new")).toBe(false);
  });

  test("runGraph releases the run lock when the run id already exists", async () => {
    const { root, stateDir } = scratch("dup");
    writeFileSync(join(root, "a.txt"), "x");
    const db = openLog(":memory:");
    startRun(db, "dup");
    await expect(
      runGraph(db, "dup", buildDirectGraph({ id: "d", tool: "read_file", args: { path: "a.txt" } }), { mode: "build", projectRoot: root, stateDir }),
    ).rejects.toThrow();
    expect(isRunProcessLockAlive(stateDir, "dup")).toBe(false);
  });

  test("resumeGraph holds the run lock before the run leaves paused", async () => {
    const { root, stateDir } = scratch("resume");
    const raw = openLog(":memory:");
    const manifest: GraphManifestSpec = {
      id: "ask",
      version: "1.0.0",
      entryNodeId: "a1",
      nodes: [
        { id: "a1", kind: "ask", question: "q?" },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "a1", to: "s1" }],
    };
    const p = await runGraph(raw, "res", manifest, { mode: "build", projectRoot: root, stateDir });
    expect(p.status).toBe("paused");
    const seen: boolean[] = [];
    const db = probeDb(raw, /^UPDATE runs SET status = \?/, (a) => {
      if (a[0] === "running") seen.push(isRunProcessLockAlive(stateDir, "res"));
    });
    const out = await resumeGraph(db, "res", { mode: "build", projectRoot: root, stateDir, answer: "yes" });
    expect(out.status).toBe("succeeded");
    expect(seen).toEqual([true]);
    expect(isRunProcessLockAlive(stateDir, "res")).toBe(false);
  });

  test("sweep re-checks the workspace lease inside its transaction", () => {
    const { root, stateDir } = scratch("lease");
    const db = openLog(":memory:");
    startRun(db, "R");
    let lease: ReturnType<typeof acquireWorkspaceLease> | null = null;
    const swept = sweepOrphans(db, undefined, {
      stateDir,
      _beforeSweepRun: (id) => {
        if (id === "R") lease = acquireWorkspaceLease(db, "R", [root], { stateDir });
      },
    });
    expect(swept).toEqual([]);
    expect((db.query("SELECT status FROM runs WHERE id = 'R'").get() as { status: string }).status).toBe("proposed");
    if (lease) releaseWorkspaceLease(db, "R", lease);
  });

  test("sweep re-checks the run lock inside its transaction", () => {
    const { stateDir } = scratch("runlock");
    const db = openLog(":memory:");
    startRun(db, "R");
    const swept = sweepOrphans(db, undefined, {
      stateDir,
      _beforeSweepRun: (id) => {
        if (id === "R") acquireRunProcessLock(stateDir, "R");
      },
    });
    releaseRunProcessLock(stateDir, "R");
    expect(swept).toEqual([]);
  });
});

describe("#17 checkpoint creation is atomic", () => {
  test("a failed checkpoints-row insert leaves no checkpoint.created event", () => {
    const { root, stateDir } = scratch("ckpt");
    writeFileSync(join(root, "a.txt"), "A");
    const db = openLog(":memory:");
    startRun(db, "r1");
    db.exec("CREATE TRIGGER ckpt_fail BEFORE INSERT ON checkpoints BEGIN SELECT RAISE(ABORT, 'injected'); END;");
    expect(() => createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c1", projectRoot: root, stateDir })).toThrow("injected");
    db.exec("DROP TRIGGER ckpt_fail;");
    expect(readRun(db, "r1").filter((e) => e.kind === "checkpoint.created")).toEqual([]);
    expect(db.query("SELECT id FROM checkpoints WHERE run_id = 'r1'").all()).toEqual([]);
    const ok = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c1", projectRoot: root, stateDir });
    expect(ok.checkpointId).toBeGreaterThan(0);
  });
});

describe("#18 rollback completion is atomic and a retry converges", () => {
  const manifest: GraphManifestSpec = {
    id: "rb",
    version: "1.0.0",
    entryNodeId: "c1",
    nodes: [
      { id: "c1", kind: "checkpoint", label: "base" },
      { id: "w1", kind: "act", tool: "write_file", args: { path: "a.txt", content: "AFTER" } },
      { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "a.txt" } },
      { id: "ask1", kind: "ask", question: "hold" },
      { id: "s1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [
      { from: "c1", to: "w1" },
      { from: "w1", to: "v1" },
      { from: "v1", to: "ask1", when: "pass" },
      { from: "ask1", to: "s1" },
    ],
  };

  for (const failingKind of ["checkpoint.restored", "rollback.completed"]) {
    test(`crash at ${failingKind}: neither completion event lands, and the retry finishes the rollback`, async () => {
      const { root, stateDir } = scratch(`rb-${failingKind}`);
      const abs = join(root, "a.txt");
      writeFileSync(abs, "BEFORE");
      const db = openLog(":memory:");
      const p = await runGraph(db, "rb", manifest, { mode: "build", projectRoot: root, stateDir });
      expect(p.status).toBe("paused");
      expect(readFileSync(abs, "utf8")).toBe("AFTER");
      const ckptId = (db.query("SELECT id FROM checkpoints WHERE run_id = 'rb' AND label = 'base'").get() as { id: number }).id;

      db.exec(
        `CREATE TRIGGER rb_fail BEFORE INSERT ON events WHEN NEW.kind = '${failingKind}' BEGIN SELECT RAISE(ABORT, 'injected'); END;`,
      );
      await expect(rollbackToCheckpoint(db, "rb", ckptId, { registry: defaultRegistry(), projectRoot: root, stateDir })).rejects.toThrow("injected");
      db.exec("DROP TRIGGER rb_fail;");
      expect(readFileSync(abs, "utf8")).toBe("BEFORE");
      const kinds = readRun(db, "rb").map((e) => e.kind);
      expect(kinds).not.toContain("checkpoint.restored");
      expect(kinds).not.toContain("rollback.completed");

      const retry = await rollbackToCheckpoint(db, "rb", ckptId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(retry).toMatchObject({ ok: true });
      expect(readFileSync(abs, "utf8")).toBe("BEFORE");
      const after = readRun(db, "rb").map((e) => e.kind);
      expect(after.filter((k) => k === "rollback.completed").length).toBe(1);
      expect(after).not.toContain("rollback.blocked");
      expect((db.query("SELECT COUNT(*) AS n FROM proj_rollbacks WHERE run_id = 'rb'").get() as { n: number }).n).toBe(1);
    });
  }

  test("without an interrupted rollback, the same disk state is still drift", async () => {
    const { root, stateDir } = scratch("rb-drift");
    const abs = join(root, "a.txt");
    writeFileSync(abs, "BEFORE");
    const db = openLog(":memory:");
    await runGraph(db, "rb", manifest, { mode: "build", projectRoot: root, stateDir });
    const ckptId = (db.query("SELECT id FROM checkpoints WHERE run_id = 'rb' AND label = 'base'").get() as { id: number }).id;
    writeFileSync(abs, "BEFORE");
    const res = await rollbackToCheckpoint(db, "rb", ckptId, { registry: defaultRegistry(), projectRoot: root, stateDir });
    expect(res).toMatchObject({ ok: false, blocked: true });
  });
});

describe("#18 retry branches", () => {
  async function crashThenRetry(
    db: SqlDb,
    runId: string,
    ckptId: number,
    root: string,
    stateDir: string,
    extra: Record<string, unknown> = {},
  ) {
    db.exec("CREATE TRIGGER rb_fail BEFORE INSERT ON events WHEN NEW.kind = 'rollback.completed' BEGIN SELECT RAISE(ABORT, 'injected'); END;");
    await expect(rollbackToCheckpoint(db, runId, ckptId, { registry: defaultRegistry(), projectRoot: root, stateDir, ...extra })).rejects.toThrow("injected");
    db.exec("DROP TRIGGER rb_fail;");
    return rollbackToCheckpoint(db, runId, ckptId, { registry: defaultRegistry(), projectRoot: root, stateDir, ...extra });
  }
  const ckptOf = (db: SqlDb, runId: string) =>
    (db.query("SELECT id FROM checkpoints WHERE run_id = ? AND label = 'base'").get(runId) as { id: number }).id;

  test("a file created after the checkpoint and already unlinked is not drift", async () => {
    const { root, stateDir } = scratch("rb-unlink");
    const db = openLog(":memory:");
    const m: GraphManifestSpec = {
      id: "u",
      version: "1.0.0",
      entryNodeId: "c1",
      nodes: [
        { id: "c1", kind: "checkpoint", label: "base" },
        { id: "w1", kind: "act", tool: "write_file", args: { path: "new.txt", content: "NEW" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "new.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "c1", to: "w1" },
        { from: "w1", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };
    expect((await runGraph(db, "u", m, { mode: "build", projectRoot: root, stateDir })).status).toBe("succeeded");
    const res = await crashThenRetry(db, "u", ckptOf(db, "u"), root, stateDir);
    expect(res).toMatchObject({ ok: true });
    expect(existsSync(join(root, "new.txt"))).toBe(false);
  });

  test("a path missing from an unscoped checkpoint is restored from its pre-write backup", async () => {
    const { root, stateDir } = scratch("rb-backup");
    const db = openLog(":memory:");
    const m: GraphManifestSpec = {
      id: "b",
      version: "1.0.0",
      entryNodeId: "c1",
      nodes: [
        { id: "c1", kind: "checkpoint", label: "base" },
        { id: "ask0", kind: "ask", question: "go" },
        { id: "w1", kind: "act", tool: "write_file", args: { path: "late.txt", content: "AFTER" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "late.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "c1", to: "ask0" },
        { from: "ask0", to: "w1" },
        { from: "w1", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };
    expect((await runGraph(db, "b", m, { mode: "build", projectRoot: root, stateDir })).status).toBe("paused");
    writeFileSync(join(root, "late.txt"), "USER");
    const done = await resumeGraph(db, "b", { mode: "build", projectRoot: root, stateDir, answer: "go", ackDrift: true });
    expect(done.status).toBe("succeeded");
    expect(readFileSync(join(root, "late.txt"), "utf8")).toBe("AFTER");
    const res = await crashThenRetry(db, "b", ckptOf(db, "b"), root, stateDir);
    expect(res).toMatchObject({ ok: true });
    expect(readFileSync(join(root, "late.txt"), "utf8")).toBe("USER");
  });

  test("finished compensations do not re-run, and the first PRE_RESTORE is the one recorded", async () => {
    const { root, stateDir } = scratch("rb-comp");
    writeFileSync(join(root, "t.txt"), "BEFORE");
    const db = openLog(":memory:");
    const m: GraphManifestSpec = {
      id: "c",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "c1",
      nodes: [
        { id: "c1", kind: "checkpoint", label: "base" },
        {
          id: "w-comp",
          kind: "act",
          tool: "write_file",
          args: { path: "t.txt", content: "AFTER" },
          reversibility: "compensable",
          compensate: { description: "receipt", tool: "write_file", args: { path: "receipt.txt", content: "r" } },
        },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "t.txt" } },
        { id: "s1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "c1", to: "w-comp" },
        { from: "w-comp", to: "v1" },
        { from: "v1", to: "s1", when: "pass" },
      ],
    };
    expect((await runGraph(db, "c", m, { mode: "build", projectRoot: root, stateDir })).status).toBe("succeeded");
    let calls = 0;
    const nodeCompensators = new Map([["w-comp", async () => void calls++]]);
    const res = await crashThenRetry(db, "c", ckptOf(db, "c"), root, stateDir, { nodeCompensators });
    expect(res).toMatchObject({ ok: true });
    expect(calls).toBe(1);
    expect(readFileSync(join(root, "t.txt"), "utf8")).toBe("BEFORE");
    const events = readRun(db, "c");
    expect(events.filter((e) => e.kind === "checkpoint.created" && JSON.parse(e.payload).label.startsWith("PRE_RESTORE_")).length).toBe(1);
    const done = events.find((e) => e.kind === "rollback.completed")!;
    const pre = db.query("SELECT event_id FROM checkpoints WHERE id = ?").get(JSON.parse(done.payload).preRestoreCheckpointId) as { event_id: number };
    const preEvent = events.find((e) => e.id === pre.event_id)!;
    const manifest = readManifest<CheckpointManifest>(stateDir, JSON.parse(preEvent.payload).manifestRef);
    expect(manifest.entries.map((e) => e.sha256)).toEqual([sha256Hex(Buffer.from("AFTER"))]);
  });
});
