import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint, type CheckpointManifest } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { readManifest, sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `rt2-c-rb-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

function latestPreRestoreEntry(db: ReturnType<typeof openLog>, runId: string, stateDir: string, abs: string) {
  const events = readRun(db, runId);
  const done = events.filter((e) => e.kind === "rollback.completed").at(-1)!;
  const preId = (JSON.parse(done.payload) as { preRestoreCheckpointId: number }).preRestoreCheckpointId;
  const preEvId = (db.query("SELECT event_id FROM checkpoints WHERE id = ?").get(preId) as { event_id: number }).event_id;
  const preEv = events.find((e) => e.id === preEvId)!;
  const mf = readManifest<CheckpointManifest>(stateDir, JSON.parse(preEv.payload).manifestRef);
  return mf.entries.find((e) => e.absHash === hashCanonicalPath(abs))!;
}

describe("rollbackToCheckpoint writtenSincePrior bugs", () => {
  test("failed tool.result (ok: false) after interruptedPreRestore does not overwrite pre-rollback bytes in PRE_RESTORE", async () => {
    const { base, root, stateDir } = scratch("ok-false");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "r1");
      const a = join(root, "a.txt");
      writeFileSync(a, "A0");
      const ckpt = createCheckpoint(db, "r1", { registry: defaultRegistry(), projectRoot: root, stateDir, label: "c0" });

      const outA = await writeFileTool.run({ path: "a.txt", content: "A1" }, { projectRoot: root, abs: a, stateDir });
      appendEvent(
        db,
        "r1",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "reversible",
          targetHash: hashCanonicalPath(a),
          targetManifestRef: writeManifest(stateDir, { abs: a }),
          output: outA,
        },
        { actor: "tool" },
      );

      db.exec("CREATE TRIGGER rb_fail BEFORE INSERT ON events WHEN NEW.kind = 'rollback.completed' BEGIN SELECT RAISE(ABORT, 'crash1'); END;");
      await expect(rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir })).rejects.toThrow("crash1");
      db.exec("DROP TRIGGER rb_fail;");
      expect(readFileSync(a, "utf8")).toBe("A0");

      appendEvent(
        db,
        "r1",
        "tool.result",
        {
          tool: "write_file",
          ok: false,
          effectClass: "file_write",
          targetHash: hashCanonicalPath(a),
          error: "CAS expectedSha256 mismatch on a.txt",
        },
        { actor: "tool" },
      );

      const res = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res.ok).toBe(true);
      const entryA = latestPreRestoreEntry(db, "r1", stateDir, a);
      expect(entryA.sha256).toBe(sha256Hex(Buffer.from("A1")));
    } finally {
      db.close();
    }
  });

  test("already rolled-back tool.result after interruptedPreRestore does not overwrite pre-rollback bytes in PRE_RESTORE", async () => {
    const { base, root, stateDir } = scratch("rolled-back");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "r2");
      const a = join(root, "a.txt");
      writeFileSync(a, "A0");
      const c0 = createCheckpoint(db, "r2", { registry: defaultRegistry(), projectRoot: root, stateDir, label: "c0" });

      const outA1 = await writeFileTool.run({ path: "a.txt", content: "A1" }, { projectRoot: root, abs: a, stateDir });
      appendEvent(
        db,
        "r2",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "reversible",
          targetHash: hashCanonicalPath(a),
          targetManifestRef: writeManifest(stateDir, { abs: a }),
          output: outA1,
        },
        { actor: "tool" },
      );

      db.exec("CREATE TRIGGER rb_fail BEFORE INSERT ON events WHEN NEW.kind = 'rollback.completed' BEGIN SELECT RAISE(ABORT, 'crash1'); END;");
      await expect(rollbackToCheckpoint(db, "r2", c0.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir })).rejects.toThrow("crash1");
      db.exec("DROP TRIGGER rb_fail;");
      expect(readFileSync(a, "utf8")).toBe("A0");

      const c1 = createCheckpoint(db, "r2", { registry: defaultRegistry(), projectRoot: root, stateDir, label: "c1" });
      const outA2 = await writeFileTool.run({ path: "a.txt", content: "A2" }, { projectRoot: root, abs: a, stateDir });
      appendEvent(
        db,
        "r2",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "reversible",
          targetHash: hashCanonicalPath(a),
          targetManifestRef: writeManifest(stateDir, { abs: a }),
          output: outA2,
        },
        { actor: "tool" },
      );
      const rb1 = await rollbackToCheckpoint(db, "r2", c1.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(rb1.ok).toBe(true);
      expect(readFileSync(a, "utf8")).toBe("A0");

      const rb0 = await rollbackToCheckpoint(db, "r2", c0.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(rb0.ok).toBe(true);
      const entryA = latestPreRestoreEntry(db, "r2", stateDir, a);
      expect(entryA.sha256).toBe(sha256Hex(Buffer.from("A1")));
    } finally {
      db.close();
    }
  });

  test("post-crash write logged without top-level targetHash is still snapshotted into PRE_RESTORE", async () => {
    const { base, root, stateDir } = scratch("no-target-hash");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "r3");
      const a = join(root, "a.txt");
      writeFileSync(a, "A0");
      const c0 = createCheckpoint(db, "r3", { registry: defaultRegistry(), projectRoot: root, stateDir, label: "c0" });

      const outA1 = await writeFileTool.run({ path: "a.txt", content: "A1" }, { projectRoot: root, abs: a, stateDir });
      appendEvent(db, "r3", "tool.result", { tool: "write_file", ok: true, effectClass: "file_write", reversibility: "reversible", output: outA1 }, { actor: "tool" });

      db.exec("CREATE TRIGGER rb_fail BEFORE INSERT ON events WHEN NEW.kind = 'rollback.completed' BEGIN SELECT RAISE(ABORT, 'crash1'); END;");
      await expect(rollbackToCheckpoint(db, "r3", c0.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir })).rejects.toThrow("crash1");
      db.exec("DROP TRIGGER rb_fail;");
      expect(readFileSync(a, "utf8")).toBe("A0");

      const outA2 = await writeFileTool.run({ path: "a.txt", content: "A2" }, { projectRoot: root, abs: a, stateDir });
      appendEvent(db, "r3", "tool.result", { tool: "write_file", ok: true, effectClass: "file_write", reversibility: "reversible", output: outA2 }, { actor: "tool" });

      const res = await rollbackToCheckpoint(db, "r3", c0.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res.ok).toBe(true);
      expect(readFileSync(a, "utf8")).toBe("A0");
      const entryA = latestPreRestoreEntry(db, "r3", stateDir, a);
      expect(entryA.sha256).toBe(sha256Hex(Buffer.from("A2")));
    } finally {
      db.close();
    }
  });
});
