import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { writeManifest } from "../src/core/state-dir.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { listJournals } from "../src/core/store/restore-journal.ts";
import { recoverRestoreJournals } from "../src/core/store/restore-startup.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `lma-rb-journal-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

type Db = ReturnType<typeof openLog>;

async function loggedWrite(db: Db, runId: string, root: string, stateDir: string, rel: string, content: string, absIn?: string) {
  const abs = absIn ?? join(root, rel);
  const output = await writeFileTool.run(
    { path: absIn ?? rel, content },
    { projectRoot: root, abs, stateDir, allowedRoots: absIn ? [join(abs, "..")] : undefined },
  );
  appendEvent(
    db,
    runId,
    "tool.result",
    {
      tool: "write_file",
      ok: true,
      effectClass: "file_write",
      reversibility: "reversible",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      output,
    },
    { actor: "tool" },
  );
}

async function setup(name: string) {
  const s = scratch(name);
  const db = openLog(join(s.base, "harness.db"));
  startRun(db, "r1");
  writeFileSync(join(s.root, "a.txt"), "A0");
  mkdirSync(join(s.root, "sub"));
  writeFileSync(join(s.root, "sub", "c.txt"), "C0");
  const ckpt = createCheckpoint(db, "r1", { registry: defaultRegistry(), projectRoot: s.root, stateDir: s.stateDir, label: "c0" });
  await loggedWrite(db, "r1", s.root, s.stateDir, "a.txt", "A1");
  await loggedWrite(db, "r1", s.root, s.stateDir, "b.txt", "B1");
  await loggedWrite(db, "r1", s.root, s.stateDir, "sub/c.txt", "C1");
  return { ...s, db, ckpt };
}

function files(root: string) {
  return {
    a: readFileSync(join(root, "a.txt"), "utf8"),
    b: existsSync(join(root, "b.txt")) ? readFileSync(join(root, "b.txt"), "utf8") : null,
    c: readFileSync(join(root, "sub", "c.txt"), "utf8"),
  };
}

const BEFORE = { a: "A1", b: "B1", c: "C1" };
const TARGET = { a: "A0", b: null, c: "C0" };

function kinds(db: Db, kind: string) {
  return readRun(db, "r1").filter((e) => e.kind === kind);
}

function preRestoreIds(db: Db): number[] {
  return (db.query("SELECT id FROM checkpoints WHERE label LIKE 'PRE_RESTORE_%' ORDER BY id").all() as { id: number }[]).map(
    (r) => r.id,
  );
}

describe("model rollback through the restore journal", () => {
  test("restores the written files, closes with a journal id and leaves no journal", async () => {
    const { db, root, stateDir, ckpt } = await setup("basic");
    try {
      const res = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res.ok).toBe(true);
      expect(files(root)).toEqual(TARGET);
      const expected = ["a.txt", "b.txt", join("sub", "c.txt")].map((r) => join(root, r)).sort();
      expect([...(res as { restoredPaths: string[] }).restoredPaths].sort()).toEqual(expected);
      const done = JSON.parse(kinds(db, "rollback.completed")[0].payload) as { journalId?: string };
      expect(typeof done.journalId).toBe("string");
      const restored = JSON.parse(kinds(db, "checkpoint.restored")[0].payload) as { journalId?: string };
      expect(restored.journalId).toBe(done.journalId);
      expect(listJournals(stateDir)).toEqual([]);
    } finally {
      db.close();
    }
  });

  const points: Array<{ step: "applying" | "before-op" | "after-ops" | "applied"; op?: number; wins: boolean }> = [
    { step: "applying", wins: false },
    { step: "before-op", op: 0, wins: false },
    { step: "before-op", op: 1, wins: false },
    { step: "before-op", op: 2, wins: false },
    { step: "after-ops", wins: true },
    { step: "applied", wins: true },
  ];
  for (const p of points) {
    test(`crash at ${p.step}${p.op === undefined ? "" : ` ${p.op}`} recovers to exactly before or after`, async () => {
      const { db, root, stateDir, ckpt } = await setup(`crash-${p.step}-${p.op ?? "x"}`);
      try {
        const crashAt = (step: string, op?: number) => {
          if (step === p.step && (p.op === undefined || op === p.op)) throw new Error("simulated crash");
        };
        await expect(rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir, crashAt })).rejects.toThrow(
          "simulated crash",
        );
        expect(listJournals(stateDir).length).toBe(1);
        recoverRestoreJournals(db, stateDir);
        expect(listJournals(stateDir)).toEqual([]);
        expect(files(root)).toEqual(p.wins ? TARGET : BEFORE);
        expect(kinds(db, "rollback.completed").length).toBe(p.wins ? 1 : 0);
        recoverRestoreJournals(db, stateDir);
        expect(kinds(db, "rollback.completed").length).toBe(p.wins ? 1 : 0);
        if (!p.wins) {
          const firstPre = preRestoreIds(db);
          expect(firstPre.length).toBe(1);
          const again = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
          expect(again.ok).toBe(true);
          expect(files(root)).toEqual(TARGET);
          const done = JSON.parse(kinds(db, "rollback.completed")[0].payload) as { preRestoreCheckpointId: number };
          expect(done.preRestoreCheckpointId).toBe(firstPre[0]);
          expect(preRestoreIds(db)).toEqual(firstPre);
        }
      } finally {
        db.close();
      }
    });
  }

  test("a user edit in the crash window stops as a conflict, keeps the user's bytes and drops the journal", async () => {
    const { db, root, stateDir, ckpt } = await setup("conflict");
    try {
      const crashAt = (step: string, op?: number) => {
        if (step === "before-op" && op === 2) throw new Error("simulated crash");
      };
      await expect(rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir, crashAt })).rejects.toThrow(
        "simulated crash",
      );
      writeFileSync(join(root, "sub", "c.txt"), "USER");
      writeFileSync(join(root, "a.txt"), "USER-A");
      recoverRestoreJournals(db, stateDir);
      expect(kinds(db, "restore.conflict").length).toBe(1);
      expect(listJournals(stateDir).length).toBe(0);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("USER-A");
      expect(readFileSync(join(root, "sub", "c.txt"), "utf8")).toBe("USER");
      expect(kinds(db, "rollback.completed").length).toBe(0);
    } finally {
      db.close();
    }
  });

  test("a plan with a path outside the project root uses the old loop", async () => {
    const s = scratch("outside");
    const outsideDir = join(s.base, "outside");
    mkdirSync(outsideDir);
    const outside = join(outsideDir, "o.txt");
    writeFileSync(outside, "O0");
    const db = openLog(join(s.base, "harness.db"));
    try {
      startRun(db, "r1");
      writeFileSync(join(s.root, "a.txt"), "A0");
      const ckpt = createCheckpoint(db, "r1", { registry: defaultRegistry(),
        projectRoot: s.root,
        stateDir: s.stateDir,
        label: "c0",
        allowedRoots: [outsideDir],
        paths: [join(s.root, "a.txt"), outside],
      });
      await loggedWrite(db, "r1", s.root, s.stateDir, "a.txt", "A1");
      await loggedWrite(db, "r1", s.root, s.stateDir, "o.txt", "O1", outside);
      const calls: string[] = [];
      const res = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { registry: defaultRegistry(),
        projectRoot: s.root,
        stateDir: s.stateDir,
        allowedRoots: [outsideDir],
        crashAt: (step) => {
          calls.push(step);
        },
      });
      expect(res.ok).toBe(true);
      expect(calls).toEqual([]);
      expect(readFileSync(join(s.root, "a.txt"), "utf8")).toBe("A0");
      expect(readFileSync(outside, "utf8")).toBe("O0");
      const done = JSON.parse(kinds(db, "rollback.completed")[0].payload) as { journalId?: string };
      expect(done.journalId).toBeUndefined();
      expect(existsSync(join(s.stateDir, "journals")) ? readdirSync(join(s.stateDir, "journals")) : []).toEqual([]);
    } finally {
      db.close();
    }
  });
});
