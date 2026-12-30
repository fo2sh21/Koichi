import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { sha256Hex, storeBlob, writeManifest } from "../src/core/state-dir.ts";
import { runRewind } from "../src/daemon/sessions/rewind-command.ts";
import { restoreLaterRunWrites } from "../src/daemon/sessions/rewind-files.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rw-out-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const scratchDir = join(base, "scratch");
  const autoDir = join(base, "auto-outside");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  mkdirSync(autoDir, { recursive: true });
  return { base, stateDir, projectRoot, scratchDir, autoDir };
}

function logWrite(
  db: ReturnType<typeof openLog>,
  stateDir: string,
  runId: string,
  abs: string,
  opts: { existedBefore: boolean; preSha256: string | null; postSha256: string; backupBlobRef: string | null },
) {
  appendEvent(
    db,
    runId,
    "tool.result",
    {
      nodeId: "n1",
      tool: "write_file",
      reversibility: "reversible",
      effectClass: "file_write",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      ok: true,
      output: {
        abs,
        path: abs,
        existedBefore: opts.existedBefore,
        preSha256: opts.preSha256,
        postSha256: opts.postSha256,
        backupBlobRef: opts.backupBlobRef,
        createdDirs: [],
      },
    },
    { actor: "tool" },
  );
}

function callSync<T>(fn: () => T): { ok: true; value: T } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("rewind over outside-project paths without allowedRoots", () => {
  test("rewindSession succeeds over later turn writes to scratch and auto-outside folders", async () => {
    const { stateDir, projectRoot, scratchDir, autoDir } = makeDirs();
    const db = openLog(join(stateDir, "harness.db"));
    try {
      const registry = defaultRegistry();
      const sessions = new SessionStore(db);
      const sess = sessions.create({ projectRoot, mode: "build" });
      const deps: SessionDeps = {
        db,
        sessions,
        stateDir,
        catalog: defaultCatalog(),
        fanout: { publish: () => {} } as never,
      };

      const baseFile = join(projectRoot, "a.txt");
      writeFileSync(baseFile, "a v1\n", "utf8");

      const t1 = sessions.beginTurn(sess.sessionId);
      startRun(db, t1.runId);
      setRunStatus(db, t1.runId, "approved", "kernel");
      setRunStatus(db, t1.runId, "running", "kernel");
      const ckpt = createCheckpoint(db, t1.runId, {
        registry,
        label: "PRE_TURN",
        projectRoot,
        paths: ["a.txt"],
        explicitScope: true,
        stateDir,
      });
      setRunStatus(db, t1.runId, "succeeded", "kernel");

      const t2 = sessions.beginTurn(sess.sessionId);
      startRun(db, t2.runId);
      setRunStatus(db, t2.runId, "approved", "kernel");
      setRunStatus(db, t2.runId, "running", "kernel");

      const scratchFile = join(scratchDir, "tmp.txt");
      const autoFile = join(autoDir, "out.txt");
      writeFileSync(scratchFile, "scratch v1\n", "utf8");
      const scratchBak = storeBlob(stateDir, Buffer.from("scratch v1\n", "utf8"));
      writeFileSync(scratchFile, "scratch v2\n", "utf8");
      writeFileSync(autoFile, "auto new\n", "utf8");

      logWrite(db, stateDir, t2.runId, scratchFile, {
        existedBefore: true,
        preSha256: sha256Hex("scratch v1\n"),
        postSha256: sha256Hex("scratch v2\n"),
        backupBlobRef: scratchBak,
      });
      logWrite(db, stateDir, t2.runId, autoFile, {
        existedBefore: false,
        preSha256: null,
        postSha256: sha256Hex("auto new\n"),
        backupBlobRef: null,
      });
      setRunStatus(db, t2.runId, "succeeded", "kernel");

      await runRewind(deps, sess.sessionId, String(ckpt.checkpointId), { mode: "both" });
      expect(readFileSync(scratchFile, "utf8")).toBe("scratch v1\n");
      expect(existsSync(autoFile)).toBe(false);
    } finally {
      db.close();
    }
  });

  test("removed scratch folder does not block rollback or restoreLaterRunWrites", async () => {
    const { stateDir, projectRoot, scratchDir } = makeDirs();
    const db = openLog(join(stateDir, "harness.db"));
    try {
      const registry = defaultRegistry();
      startRun(db, "r-1");
      setRunStatus(db, "r-1", "approved", "kernel");
      setRunStatus(db, "r-1", "running", "kernel");
      const baseFile = join(projectRoot, "a.txt");
      writeFileSync(baseFile, "a v1\n", "utf8");
      const ckpt = createCheckpoint(db, "r-1", {
        registry,
        label: "PRE_EXEC",
        projectRoot,
        stateDir,
      });

      const goneFile = join(scratchDir, "nested", "gone.txt");
      mkdirSync(join(scratchDir, "nested"), { recursive: true });
      writeFileSync(goneFile, "temp\n", "utf8");
      logWrite(db, stateDir, "r-1", goneFile, {
        existedBefore: false,
        preSha256: null,
        postSha256: sha256Hex("temp\n"),
        backupBlobRef: null,
      });
      rmSync(scratchDir, { recursive: true, force: true });

      const rolledDrift = await rollbackToCheckpoint(db, "r-1", ckpt.checkpointId, {
        projectRoot,
        stateDir,
        registry,
      });
      expect(rolledDrift.ok).toBe(false);
      expect(rolledDrift.reason).toContain("externally deleted");

      const restored = restoreLaterRunWrites({
        db,
        runId: "r-1",
        manifestRef: ckpt.manifestRef,
        stateDir,
        registry,
      });
      expect(restored).toEqual([goneFile]);

      const rolled = await rollbackToCheckpoint(db, "r-1", ckpt.checkpointId, {
        projectRoot,
        stateDir,
        registry,
        force: true,
      });
      expect(rolled).toMatchObject({ ok: true });
    } finally {
      db.close();
    }
  });

  test("outside file whose parent became a junction is refused without changing anything", async () => {
    const { base, stateDir, projectRoot, autoDir } = makeDirs();
    const victimDir = join(base, "victim");
    mkdirSync(victimDir, { recursive: true });
    const victimFile = join(victimDir, "target.txt");
    writeFileSync(victimFile, "precious\n", "utf8");

    const db = openLog(join(stateDir, "harness.db"));
    try {
      const registry = defaultRegistry();
      startRun(db, "r-j");
      setRunStatus(db, "r-j", "approved", "kernel");
      setRunStatus(db, "r-j", "running", "kernel");
      const aFile = join(projectRoot, "a.txt");
      writeFileSync(aFile, "a v1\n", "utf8");
      const ckpt = createCheckpoint(db, "r-j", {
        registry,
        label: "PRE_EXEC",
        projectRoot,
        paths: ["a.txt"],
        explicitScope: true,
        stateDir,
      });

      const aBak = storeBlob(stateDir, Buffer.from("a v1\n", "utf8"));
      writeFileSync(aFile, "a v2\n", "utf8");
      logWrite(db, stateDir, "r-j", aFile, {
        existedBefore: true,
        preSha256: sha256Hex("a v1\n"),
        postSha256: sha256Hex("a v2\n"),
        backupBlobRef: aBak,
      });

      const sub = join(autoDir, "sub");
      mkdirSync(sub, { recursive: true });
      const outFile = join(sub, "target.txt");
      writeFileSync(outFile, "precious\n", "utf8");
      logWrite(db, stateDir, "r-j", outFile, {
        existedBefore: false,
        preSha256: null,
        postSha256: sha256Hex("precious\n"),
        backupBlobRef: null,
      });

      rmSync(sub, { recursive: true, force: true });
      symlinkSync(victimDir, sub, process.platform === "win32" ? "junction" : "dir");

      const rolled = await rollbackToCheckpoint(db, "r-j", ckpt.checkpointId, {
        projectRoot,
        stateDir,
        registry,
      });
      expect(rolled.ok).toBe(false);
      expect(rolled.blocked).toBe(true);
      expect(rolled.reason).toContain("symlink segment rejected");
      expect(existsSync(victimFile)).toBe(true);
      expect(readFileSync(aFile, "utf8")).toBe("a v2\n");

      const rf = callSync(() =>
        restoreLaterRunWrites({
          db,
          runId: "r-j",
          manifestRef: ckpt.manifestRef,
          stateDir,
          registry,
        }),
      );
      expect(rf.ok).toBe(false);
      if (!rf.ok) expect((rf.error as Error).message).toContain("symlink segment rejected");
      expect(existsSync(victimFile)).toBe(true);
      expect(readFileSync(aFile, "utf8")).toBe("a v2\n");
    } finally {
      db.close();
    }
  });
});
