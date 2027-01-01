import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { sha256Hex, storeBlob } from "../src/core/state-dir.ts";
import { appendHookChanged, HOOK_CHANGED_MAX_FILES } from "../src/core/store/hook-changes.ts";
import { restoreLaterRunWrites } from "../src/daemon/sessions/rewind-files.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

let base: string;
let count = 0;
const dbs: Array<ReturnType<typeof openLog>> = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "rewind-files-hook-")));
});
afterAll(() => {
  for (const db of dbs.splice(0)) db.close();
  rmSync(base, { recursive: true, force: true });
});

function setup() {
  const root = join(base, `t-${++count}`);
  const projectRoot = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(join(root, "log.db"));
  dbs.push(db);
  startRun(db, "r1");
  setRunStatus(db, "r1", "approved", "kernel");
  setRunStatus(db, "r1", "running", "kernel");
  return { db, projectRoot, stateDir, registry: defaultRegistry() };
}

describe("restoreLaterRunWrites with hook.changed", () => {
  test("restores files formatted, created, or deleted by janitor", () => {
    const { db, projectRoot, stateDir, registry } = setup();
    const aAbs = join(projectRoot, "a.ts");
    const bAbs = join(projectRoot, "b.ts");
    const genAbs = join(projectRoot, "gen.ts");
    writeFileSync(aAbs, "orig a\n");
    writeFileSync(bAbs, "orig b\n");

    const ckpt = createCheckpoint(db, "r1", { label: "PRE_TURN", projectRoot, stateDir, registry });
    const aBackup = storeBlob(stateDir, Buffer.from("orig a\n"));

    const aEdited = "edit a\n";
    const aFmt = "edit a;\n";
    const genText = "gen\n";
    writeFileSync(aAbs, aFmt);
    unlinkSync(bAbs);
    writeFileSync(genAbs, genText);

    appendEvent(
      db,
      "r1",
      "tool.result",
      {
        nodeId: "n1",
        tool: "write_file",
        effectClass: "file_write",
        ok: true,
        output: {
          abs: aAbs,
          existedBefore: true,
          preSha256: sha256Hex("orig a\n"),
          postSha256: sha256Hex(aEdited),
          backupBlobRef: aBackup,
        },
      },
      { actor: "tool" },
    );
    appendHookChanged(db, "r1", {
      hook: "prettier",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [
        { path: "a.ts", postSha256: sha256Hex(aFmt) },
        { path: "b.ts", postSha256: null },
        { path: "gen.ts", postSha256: sha256Hex(genText), created: true },
      ],
    });

    const restored = restoreLaterRunWrites({
      db,
      runId: "r1",
      manifestRef: ckpt.manifestRef,
      stateDir,
      registry,
    });
    expect(restored.length).toBe(3);
    expect(readFileSync(aAbs, "utf8")).toBe("orig a\n");
    expect(readFileSync(bAbs, "utf8")).toBe("orig b\n");
    expect(existsSync(genAbs)).toBe(false);
  });

  test("refuses to unlink an unmarked janitor-only file", () => {
    const { db, projectRoot, stateDir, registry } = setup();
    const keepAbs = join(projectRoot, "keep.txt");
    writeFileSync(join(projectRoot, "a.ts"), "orig");
    const ckpt = createCheckpoint(db, "r1", { label: "PRE_TURN", projectRoot, stateDir, registry });
    writeFileSync(keepAbs, "important");
    appendHookChanged(db, "r1", {
      hook: "fmt",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [{ path: "keep.txt", postSha256: sha256Hex("important") }],
    });

    let err: unknown;
    try {
      restoreLaterRunWrites({ db, runId: "r1", manifestRef: ckpt.manifestRef, stateDir, registry });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("no checkpoint baseline or pre-write backup");
    expect(existsSync(keepAbs)).toBe(true);
  });

  test("refuses a drifted new file without deleting an earlier clean new file", () => {
    const { db, projectRoot, stateDir, registry } = setup();
    writeFileSync(join(projectRoot, "a.ts"), "orig");
    const ckpt = createCheckpoint(db, "r1", { label: "PRE_TURN", projectRoot, stateDir, registry });
    const safe = join(projectRoot, "safe-new.txt");
    const drifted = join(projectRoot, "drifted-new.txt");
    writeFileSync(safe, "safe\n");
    writeFileSync(drifted, "drifted after turn\n");
    appendHookChanged(db, "r1", {
      hook: "fmt",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [
        { path: "safe-new.txt", postSha256: sha256Hex("safe\n"), created: true },
        { path: "drifted-new.txt", postSha256: sha256Hex("original hook bytes\n"), created: true },
      ],
    });

    let err: unknown;
    try {
      restoreLaterRunWrites({ db, runId: "r1", manifestRef: ckpt.manifestRef, stateDir, registry });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("externally modified after the turn wrote it");
    expect(readFileSync(safe, "utf8")).toBe("safe\n");
    expect(readFileSync(drifted, "utf8")).toBe("drifted after turn\n");
  });

  test("refuses a prepared restore without saved bytes before deleting an earlier clean new file", () => {
    const { db, projectRoot, stateDir, registry } = setup();
    writeFileSync(join(projectRoot, "a.ts"), "orig\n");
    const ckpt = createCheckpoint(db, "r1", { label: "PRE_TURN", projectRoot, stateDir, registry });
    const target = join(projectRoot, "target.txt");
    const safe = join(projectRoot, "safe-new.txt");
    writeFileSync(safe, "safe\n");
    writeFileSync(target, "edited\n");
    appendHookChanged(db, "r1", {
      hook: "fmt",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [
        { path: "safe-new.txt", postSha256: sha256Hex("safe\n"), created: true },
        { path: "target.txt", postSha256: sha256Hex("edited\n") },
      ],
    });

    let err: unknown;
    try {
      restoreLaterRunWrites({ db, runId: "r1", manifestRef: ckpt.manifestRef, stateDir, registry });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("no checkpoint baseline or pre-write backup");
    expect(readFileSync(safe, "utf8")).toBe("safe\n");
    expect(readFileSync(target, "utf8")).toBe("edited\n");
  });

  test("blocks when hook.changed exceeded 2000 files", () => {
    const { db, projectRoot, stateDir, registry } = setup();
    writeFileSync(join(projectRoot, "a.ts"), "orig");
    const ckpt = createCheckpoint(db, "r1", { label: "PRE_TURN", projectRoot, stateDir, registry });
    const files = Array.from({ length: HOOK_CHANGED_MAX_FILES + 1 }, (_, i) => ({
      path: `f-${i}.ts`,
      postSha256: "a".repeat(64),
    }));
    appendHookChanged(db, "r1", {
      hook: "big",
      hash: "h".repeat(64),
      when: "settled",
      projectRoot,
      stateDir,
      files,
    });

    let err: unknown;
    try {
      restoreLaterRunWrites({ db, runId: "r1", manifestRef: ckpt.manifestRef, stateDir, registry });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("exceeded 2000 files");
  });
});
