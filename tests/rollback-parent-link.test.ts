import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { sha256Hex, storeBlob } from "../src/core/state-dir.ts";
import { appendHookChanged } from "../src/core/store/hook-changes.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function makeDirs() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-rb-link-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const outsideDir = join(base, "outside");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  return { stateDir, projectRoot, outsideDir };
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setupLegacyRollbackScenario(replaceWithLink: boolean) {
  const { stateDir, projectRoot, outsideDir } = makeDirs();
  const scratchDir = join(outsideDir, "scratch");
  mkdirSync(scratchDir, { recursive: true });
  const victimDir = join(outsideDir, "victim");
  mkdirSync(victimDir, { recursive: true });
  const victimFile = join(victimDir, "created.txt");
  writeFileSync(victimFile, "precious outside data\n", "utf8");

  const db = openLog(join(stateDir, "harness.db"));
  const registry = defaultRegistry();
  startRun(db, "r-junc");
  setRunStatus(db, "r-junc", "approved", "kernel");
  setRunStatus(db, "r-junc", "running", "kernel");

  const subDir = join(projectRoot, "sub");
  mkdirSync(subDir, { recursive: true });
  const createdInProject = join(subDir, "created.txt");
  const scratchFile = join(scratchDir, "note.txt");
  writeFileSync(scratchFile, "scratch v1\n", "utf8");

  const ckpt = createCheckpoint(db, "r-junc", {
    registry,
    label: "PRE_EXEC",
    projectRoot,
    allowedRoots: [scratchDir],
    stateDir,
  });

  const scratchBackupRef = storeBlob(stateDir, Buffer.from("scratch v1\n", "utf8"));
  writeFileSync(scratchFile, "scratch v2\n", "utf8");
  appendEvent(
    db,
    "r-junc",
    "tool.result",
    {
      ok: true,
      nodeId: "act-1",
      tool: "write_file",
      reversibility: "reversible",
      effectClass: "file_write",
      targetHash: hashCanonicalPath(scratchFile),
      output: {
        abs: scratchFile,
        path: scratchFile,
        existedBefore: true,
        preSha256: sha256Hex("scratch v1\n"),
        postSha256: sha256Hex("scratch v2\n"),
        backupBlobRef: scratchBackupRef,
      },
    },
    { actor: "tool" },
  );

  writeFileSync(createdInProject, "precious outside data\n", "utf8");
  appendHookChanged(db, "r-junc", {
    hook: "fmt",
    hash: "a".repeat(64),
    when: "edit",
    projectRoot,
    stateDir,
    files: [{ path: "sub/created.txt", postSha256: sha256Hex("precious outside data\n"), created: true }],
  });

  if (replaceWithLink) {
    rmSync(subDir, { recursive: true, force: true });
    symlinkSync(victimDir, subDir, process.platform === "win32" ? "junction" : "dir");
  }

  return { db, registry, stateDir, projectRoot, scratchDir, scratchFile, createdInProject, victimFile, ckpt };
}

describe("rollbackToCheckpoint legacy parent link guard", () => {
  test("refuses legacy unlink through a parent link without modifying other files", async () => {
    const s = setupLegacyRollbackScenario(true);
    try {
      const rolled = await rollbackToCheckpoint(s.db, "r-junc", s.ckpt.checkpointId, {
        projectRoot: s.projectRoot,
        allowedRoots: [s.scratchDir],
        stateDir: s.stateDir,
        registry: s.registry,
      });
      expect(rolled.ok).toBe(false);
      expect(rolled.blocked).toBe(true);
      expect(existsSync(s.victimFile)).toBe(true);
      expect(readFileSync(s.scratchFile, "utf8")).toBe("scratch v2\n");

      const forced = await rollbackToCheckpoint(s.db, "r-junc", s.ckpt.checkpointId, {
        projectRoot: s.projectRoot,
        allowedRoots: [s.scratchDir],
        stateDir: s.stateDir,
        registry: s.registry,
        force: true,
      });
      expect(forced.ok).toBe(false);
      expect(forced.blocked).toBe(true);
      expect(existsSync(s.victimFile)).toBe(true);
      expect(readFileSync(s.scratchFile, "utf8")).toBe("scratch v2\n");
    } finally {
      s.db.close();
    }
  });

  test("still restores allowed-root write and unlinks normal project file without links", async () => {
    const s = setupLegacyRollbackScenario(false);
    try {
      const rolled = await rollbackToCheckpoint(s.db, "r-junc", s.ckpt.checkpointId, {
        projectRoot: s.projectRoot,
        allowedRoots: [s.scratchDir],
        stateDir: s.stateDir,
        registry: s.registry,
      });
      expect(rolled.ok).toBe(true);
      expect(readFileSync(s.scratchFile, "utf8")).toBe("scratch v1\n");
      expect(existsSync(s.createdInProject)).toBe(false);
      expect(existsSync(s.victimFile)).toBe(true);
    } finally {
      s.db.close();
    }
  });
});
