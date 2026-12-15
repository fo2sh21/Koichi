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
  const base = mkdtempSync(join(tmpdir(), `rt-d-rb-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

describe("rollback multi-crash PRE_RESTORE selection", () => {
  test("second crash retry picks newest PRE_RESTORE and preserves pre-rollback bytes of new file", async () => {
    const { base, root, stateDir } = scratch("multicrash");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "r2");
      const a = join(root, "a.txt");
      const b = join(root, "b.txt");
      writeFileSync(a, "A0");
      writeFileSync(b, "B0");
      const ckpt = createCheckpoint(db, "r2", { registry: defaultRegistry(), projectRoot: root, stateDir, label: "c0" });

      const outA = await writeFileTool.run({ path: "a.txt", content: "A1" }, { projectRoot: root, abs: a, stateDir });
      appendEvent(db, "r2", "tool.result", { tool: "write_file", ok: true, effectClass: "file_write", reversibility: "reversible", targetHash: hashCanonicalPath(a), targetManifestRef: writeManifest(stateDir, { abs: a }), output: outA }, { actor: "tool" });

      db.exec("CREATE TRIGGER rb_fail BEFORE INSERT ON events WHEN NEW.kind = 'rollback.completed' BEGIN SELECT RAISE(ABORT, 'crash1'); END;");
      await expect(rollbackToCheckpoint(db, "r2", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir })).rejects.toThrow("crash1");
      db.exec("DROP TRIGGER rb_fail;");

      const outB = await writeFileTool.run({ path: "b.txt", content: "B1" }, { projectRoot: root, abs: b, stateDir });
      appendEvent(db, "r2", "tool.result", { tool: "write_file", ok: true, effectClass: "file_write", reversibility: "reversible", targetHash: hashCanonicalPath(b), targetManifestRef: writeManifest(stateDir, { abs: b }), output: outB }, { actor: "tool" });

      db.exec("CREATE TRIGGER rb_fail2 BEFORE INSERT ON events WHEN NEW.kind = 'rollback.completed' BEGIN SELECT RAISE(ABORT, 'crash2'); END;");
      await expect(rollbackToCheckpoint(db, "r2", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir })).rejects.toThrow("crash2");
      db.exec("DROP TRIGGER rb_fail2;");
      expect(readFileSync(b, "utf8")).toBe("B0");

      const res = await rollbackToCheckpoint(db, "r2", ckpt.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res.ok).toBe(true);
      const events = readRun(db, "r2");
      const done = events.find((e) => e.kind === "rollback.completed")!;
      const preId = (JSON.parse(done.payload) as { preRestoreCheckpointId: number }).preRestoreCheckpointId;
      const preEvId = (db.query("SELECT event_id FROM checkpoints WHERE id = ?").get(preId) as { event_id: number }).event_id;
      const preEv = events.find((e) => e.id === preEvId)!;
      const mf = readManifest<CheckpointManifest>(stateDir, JSON.parse(preEv.payload).manifestRef);
      const entryB = mf.entries.find((e) => e.absHash === hashCanonicalPath(b))!;
      expect(entryB.sha256).toBe(sha256Hex(Buffer.from("B1")));
    } finally {
      db.close();
    }
  });
});
