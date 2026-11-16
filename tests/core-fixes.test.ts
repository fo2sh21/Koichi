import { afterAll, describe, test, expect } from "bun:test";
import { closeSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { createCheckpoint, rollbackToCheckpoint, type CheckpointManifest } from "../src/core/checkpoints.ts";
import { initStateDir, readManifest, sha256Hex, writeStagingPayload, writeTmpThenRename } from "../src/core/state-dir.ts";

function scratch(name: string): { base: string; root: string; stateDir: string } {
  const base = join(tmpdir(), `lma-core-fix-${process.pid}-${name}-${Date.now()}`);
  __scratchDirs.push(base);
  rmSync(base, { recursive: true, force: true });
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

const tmpLeft = (dir: string): string[] => readdirSync(dir).filter((n) => n.includes(".tmp"));

describe("#8a atomic writers do not leak .tmp files", () => {
  test("writeTmpThenRename: failing writeSync / fsyncSync / renameSync each unlink tmp, close fd, rethrow", () => {
    const { base } = scratch("helper");
    for (const failing of ["writeSync", "fsyncSync", "renameSync"] as const) {
      const closed: number[] = [];
      const ops = {
        closeSync: (fd: number) => {
          closed.push(fd);
          closeSync(fd);
        },
        [failing]: () => {
          throw new Error(`boom-${failing}`);
        },
      };
      expect(() => writeTmpThenRename(join(base, `.tmp-x-${failing}`), join(base, `t-${failing}`), Buffer.from("hi"), 0o600, ops)).toThrow(
        `boom-${failing}`,
      );
      expect(closed.length).toBe(1);
    }
    expect(tmpLeft(base)).toEqual([]);
  });

  test("writeStagingPayload: rename failure (target is a directory) leaves no .tmp", () => {
    const { stateDir } = scratch("staging");
    const { stagingDir } = initStateDir(stateDir);
    mkdirSync(join(stagingDir, "7.json"));
    const content = "hello";
    expect(() =>
      writeStagingPayload(stateDir, { proposalId: 7, path: "a.txt", mode: "create_only", contentSha256: sha256Hex(Buffer.from(content)), content }),
    ).toThrow();
    expect(tmpLeft(stagingDir)).toEqual([]);
  });
  // writeAtomicCAS, writeAtomicLockFile, restoreSingleFileSafe all delegate to writeTmpThenRename:
  // covered by helper test / code review (their targets are hash- or guard-derived, not forceable).
});

describe("#7a PRE_RESTORE with empty restore plan", () => {
  test("records zero entries, scopedToPaths true, and still emits checkpoint.created", async () => {
    const { root, stateDir } = scratch("prerestore");
    const db = openLog(":memory:");
    startRun(db, "r1");
    writeFileSync(join(root, "a.txt"), "A");
    writeFileSync(join(root, "b.txt"), "B");
    const ck = createCheckpoint(db, "r1", { label: "c1", projectRoot: root, paths: ["a.txt"], stateDir });
    const count = () => (db.query("SELECT COUNT(*) AS n FROM events WHERE run_id = 'r1' AND kind = 'checkpoint.created'").get() as { n: number }).n;
    const before = count();
    const res = await rollbackToCheckpoint(db, "r1", ck.checkpointId, { projectRoot: root, stateDir });
    expect(res.ok).toBe(true);
    expect(count()).toBe(before + 1);
    const row = db.query("SELECT payload FROM events WHERE run_id = 'r1' AND kind = 'checkpoint.created' ORDER BY id DESC LIMIT 1").get() as { payload: string };
    const payload = JSON.parse(row.payload);
    expect(payload.label).toBe(`PRE_RESTORE_${ck.checkpointId}`);
    const manifest = readManifest<CheckpointManifest>(stateDir, payload.manifestRef);
    expect(manifest.entries.length).toBe(0);
    expect(manifest.scopedToPaths).toBe(true);
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("B");
  });

  test("user checkpoint with paths: [] keeps meaning full workspace", () => {
    const { root, stateDir } = scratch("userempty");
    const db = openLog(":memory:");
    startRun(db, "r2");
    writeFileSync(join(root, "a.txt"), "A");
    const ck = createCheckpoint(db, "r2", { label: "u", projectRoot: root, paths: [], stateDir });
    expect(ck.fileCount).toBe(1);
  });
});

// Test hygiene (#8): remove every scratch dir this file created, best effort.
const __scratchDirs: string[] = [];
afterAll(() => {
  for (const d of __scratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});
