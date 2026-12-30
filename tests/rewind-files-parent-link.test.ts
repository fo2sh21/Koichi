import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { sha256Hex, storeBlob } from "../src/core/state-dir.ts";
import { appendHookChanged } from "../src/core/store/hook-changes.ts";
import { restoreLaterRunWrites } from "../src/daemon/sessions/rewind-files.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rf-link-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const outsideDir = join(base, "outside");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  return { stateDir, projectRoot, outsideDir };
}

function callRestore(fn: () => string[]): { ok: true; restored: string[] } | { ok: false; error: unknown } {
  try {
    return { ok: true, restored: fn() };
  } catch (error) {
    return { ok: false, error };
  }
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("restoreLaterRunWrites parent link guard", () => {
  test("refuses unlink through a parent link without modifying earlier files", () => {
    const { stateDir, projectRoot, outsideDir } = makeDirs();
    const victimDir = join(outsideDir, "victim");
    mkdirSync(victimDir, { recursive: true });
    const victimFile = join(victimDir, "created.txt");
    writeFileSync(victimFile, "precious outside\n", "utf8");

    const db = openLog(join(stateDir, "harness.db"));
    try {
      const registry = defaultRegistry();
      startRun(db, "r-a");
      setRunStatus(db, "r-a", "approved", "kernel");
      setRunStatus(db, "r-a", "running", "kernel");
      const baseFile = join(projectRoot, "base.txt");
      writeFileSync(baseFile, "base v1\n", "utf8");

      const ckpt = createCheckpoint(db, "r-a", {
        registry,
        label: "PRE_EXEC",
        projectRoot,
        paths: ["base.txt"],
        explicitScope: true,
        stateDir,
      });

      startRun(db, "r-b");
      setRunStatus(db, "r-b", "approved", "kernel");
      setRunStatus(db, "r-b", "running", "kernel");

      const backupRef = storeBlob(stateDir, Buffer.from("base v1\n", "utf8"));
      writeFileSync(baseFile, "base v2\n", "utf8");
      appendEvent(
        db,
        "r-b",
        "tool.result",
        {
          nodeId: "n1",
          tool: "write_file",
          effectClass: "file_write",
          ok: true,
          output: {
            abs: baseFile,
            existedBefore: true,
            preSha256: sha256Hex("base v1\n"),
            postSha256: sha256Hex("base v2\n"),
            backupBlobRef: backupRef,
          },
        },
        { actor: "tool" },
      );

      const subDir = join(projectRoot, "sub");
      mkdirSync(subDir, { recursive: true });
      const created = join(subDir, "created.txt");
      writeFileSync(created, "precious outside\n", "utf8");
      appendHookChanged(db, "r-b", {
        hook: "fmt",
        hash: "b".repeat(64),
        when: "edit",
        projectRoot,
        stateDir,
        files: [{ path: "sub/created.txt", postSha256: sha256Hex("precious outside\n"), created: true }],
      });

      rmSync(subDir, { recursive: true, force: true });
      symlinkSync(victimDir, subDir, process.platform === "win32" ? "junction" : "dir");

      const res = callRestore(() =>
        restoreLaterRunWrites({
          db,
          runId: "r-b",
          manifestRef: ckpt.manifestRef,
          stateDir,
          registry,
        }),
      );
      expect(res.ok).toBe(false);
      expect(existsSync(victimFile)).toBe(true);
      expect(readFileSync(baseFile, "utf8")).toBe("base v2\n");
    } finally {
      db.close();
    }
  });

  test("refuses restore_bytes through a parent link without modifying earlier files", () => {
    const { stateDir, projectRoot, outsideDir } = makeDirs();
    const victimDir = join(outsideDir, "victim");
    mkdirSync(victimDir, { recursive: true });
    const victimFile = join(victimDir, "note.txt");
    writeFileSync(victimFile, "victim bytes\n", "utf8");

    const db = openLog(join(stateDir, "harness.db"));
    try {
      const registry = defaultRegistry();
      startRun(db, "r-a");
      setRunStatus(db, "r-a", "approved", "kernel");
      setRunStatus(db, "r-a", "running", "kernel");
      const baseFile = join(projectRoot, "base.txt");
      const subDir = join(projectRoot, "sub");
      mkdirSync(subDir, { recursive: true });
      const noteFile = join(subDir, "note.txt");
      writeFileSync(baseFile, "base v1\n", "utf8");
      writeFileSync(noteFile, "note v1\n", "utf8");

      const ckpt = createCheckpoint(db, "r-a", {
        registry,
        label: "PRE_EXEC",
        projectRoot,
        paths: ["base.txt", "sub/note.txt"],
        explicitScope: true,
        stateDir,
      });

      startRun(db, "r-b");
      setRunStatus(db, "r-b", "approved", "kernel");
      setRunStatus(db, "r-b", "running", "kernel");
      writeFileSync(baseFile, "base v2\n", "utf8");
      appendEvent(
        db,
        "r-b",
        "tool.result",
        {
          nodeId: "n1",
          tool: "write_file",
          effectClass: "file_write",
          ok: true,
          output: {
            abs: baseFile,
            existedBefore: true,
            preSha256: sha256Hex("base v1\n"),
            postSha256: sha256Hex("base v2\n"),
            backupBlobRef: storeBlob(stateDir, Buffer.from("base v1\n", "utf8")),
          },
        },
        { actor: "tool" },
      );
      appendEvent(
        db,
        "r-b",
        "tool.result",
        {
          nodeId: "n2",
          tool: "write_file",
          effectClass: "file_write",
          ok: true,
          output: {
            abs: noteFile,
            existedBefore: true,
            preSha256: sha256Hex("note v1\n"),
            postSha256: sha256Hex("victim bytes\n"),
            backupBlobRef: storeBlob(stateDir, Buffer.from("note v1\n", "utf8")),
          },
        },
        { actor: "tool" },
      );

      rmSync(subDir, { recursive: true, force: true });
      symlinkSync(victimDir, subDir, process.platform === "win32" ? "junction" : "dir");

      const res = callRestore(() =>
        restoreLaterRunWrites({
          db,
          runId: "r-b",
          manifestRef: ckpt.manifestRef,
          stateDir,
          registry,
        }),
      );
      expect(res.ok).toBe(false);
      expect(readFileSync(victimFile, "utf8")).toBe("victim bytes\n");
      expect(readFileSync(baseFile, "utf8")).toBe("base v2\n");
    } finally {
      db.close();
    }
  });

  test("still restores a write to an allowed root outside the project", () => {
    const { stateDir, projectRoot, outsideDir } = makeDirs();
    const scratchDir = join(outsideDir, "scratch");
    mkdirSync(scratchDir, { recursive: true });
    const scratchFile = join(scratchDir, "note.txt");
    writeFileSync(scratchFile, "scratch v1\n", "utf8");

    const db = openLog(join(stateDir, "harness.db"));
    try {
      const registry = defaultRegistry();
      startRun(db, "r-a");
      setRunStatus(db, "r-a", "approved", "kernel");
      setRunStatus(db, "r-a", "running", "kernel");
      const ckpt = createCheckpoint(db, "r-a", {
        registry,
        label: "PRE_EXEC",
        projectRoot,
        allowedRoots: [scratchDir],
        paths: [scratchFile],
        explicitScope: true,
        stateDir,
      });

      startRun(db, "r-b");
      setRunStatus(db, "r-b", "approved", "kernel");
      setRunStatus(db, "r-b", "running", "kernel");
      writeFileSync(scratchFile, "scratch v2\n", "utf8");
      appendEvent(
        db,
        "r-b",
        "tool.result",
        {
          nodeId: "n1",
          tool: "write_file",
          effectClass: "file_write",
          ok: true,
          output: {
            abs: scratchFile,
            existedBefore: true,
            preSha256: sha256Hex("scratch v1\n"),
            postSha256: sha256Hex("scratch v2\n"),
            backupBlobRef: storeBlob(stateDir, Buffer.from("scratch v1\n", "utf8")),
          },
        },
        { actor: "tool" },
      );

      const restored = restoreLaterRunWrites({
        db,
        runId: "r-b",
        manifestRef: ckpt.manifestRef,
        stateDir,
        registry,
        allowedRoots: [scratchDir],
      });
      expect(restored).toEqual([scratchFile]);
      expect(readFileSync(scratchFile, "utf8")).toBe("scratch v1\n");
    } finally {
      db.close();
    }
  });
});
