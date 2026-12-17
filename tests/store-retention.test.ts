import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { writeManifest } from "../src/core/state-dir.ts";
import {
  expireCheckpoints,
  isCheckpointExpired,
  RETENTION_DAYS,
  setCheckpointPinned,
} from "../src/core/store/retention.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-ret-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "v0");
  return { base, root, stateDir };
}

function ageRow(db: ReturnType<typeof openLog>, id: number, days: number): void {
  db.query("UPDATE checkpoints SET created_at = ? WHERE id = ?").run(
    new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString(),
    id,
  );
}

describe("store retention", () => {
  test("old rows expire except the newest per run, newest PRE_RESTORE, verifier failures and pins", () => {
    expect(RETENTION_DAYS).toBe(30);
    const { root, stateDir } = scratch("rules");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      startRun(db, "r2");
      const a = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "a", projectRoot: root, stateDir });
      const b = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "b", projectRoot: root, stateDir });
      const c = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c", projectRoot: root, stateDir });
      const d = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "d", projectRoot: root, stateDir });
      const e = createCheckpoint(db, "r2", { registry: defaultRegistry(),
        preRestoreFor: a.checkpointId,
        projectRoot: root,
        stateDir,
      });
      const f = createCheckpoint(db, "r2", { registry: defaultRegistry(), label: "f", projectRoot: root, stateDir });
      for (const ck of [a, b, c, e, f]) ageRow(db, ck.checkpointId, 40);
      db.query("UPDATE checkpoints SET verifier = ? WHERE id = ?").run('{"ok": false}', b.checkpointId);
      setCheckpointPinned(db, c.checkpointId, true);
      expect(expireCheckpoints(db, Date.now())).toBe(1);
      expect(isCheckpointExpired(db, a.checkpointId)).toBe(true);
      for (const ck of [b, c, d, e, f]) expect(isCheckpointExpired(db, ck.checkpointId)).toBe(false);
      expect(expireCheckpoints(db, Date.now())).toBe(0);
      expect(() => setCheckpointPinned(db, a.checkpointId, true)).toThrow(/cannot pin expired/);
      expect(() => setCheckpointPinned(db, a.checkpointId, false)).not.toThrow();
      expect(isCheckpointExpired(db, a.checkpointId)).toBe(true);
      setCheckpointPinned(db, c.checkpointId, false);
      expect(expireCheckpoints(db, Date.now())).toBe(1);
      expect(isCheckpointExpired(db, c.checkpointId)).toBe(true);
    } finally {
      db.close();
    }
  });

  test("rollback to an expired checkpoint refuses with the expired message", async () => {
    const { base, root, stateDir } = scratch("rollback");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "r3");
      const a = join(root, "a.txt");
      const oldCk = createCheckpoint(db, "r3", { registry: defaultRegistry(), label: "old", projectRoot: root, stateDir });
      createCheckpoint(db, "r3", { registry: defaultRegistry(), label: "new", projectRoot: root, stateDir });
      const out = await writeFileTool.run({ path: "a.txt", content: "v1" }, { projectRoot: root, abs: a, stateDir });
      appendEvent(
        db,
        "r3",
        "tool.result",
        {
          tool: "write_file",
          ok: true,
          effectClass: "file_write",
          reversibility: "reversible",
          targetHash: hashCanonicalPath(a),
          targetManifestRef: writeManifest(stateDir, { abs: a }),
          output: out,
        },
        { actor: "tool" },
      );
      ageRow(db, oldCk.checkpointId, 40);
      expect(expireCheckpoints(db, Date.now())).toBe(1);
      const res = await rollbackToCheckpoint(db, "r3", oldCk.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res).toMatchObject({ ok: false, blocked: true });
      expect(String((res as { reason?: unknown }).reason ?? "")).toContain(`checkpoint ${oldCk.checkpointId} expired`);
      expect(readFileSync(a, "utf8")).toBe("v1");
    } finally {
      db.close();
    }
  });
});
