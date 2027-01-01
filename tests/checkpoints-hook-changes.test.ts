import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { sha256Hex, storeBlob, writeManifest } from "../src/core/state-dir.ts";
import { appendHookChanged, HOOK_CHANGED_MAX_FILES } from "../src/core/store/hook-changes.ts";
import { SNAPSHOT_MAX_BYTES } from "../src/core/store/packs.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

let base: string;
let count = 0;
const dbs: Array<ReturnType<typeof openLog>> = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ckpt-hook-changes-")));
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

function logWrite(
  db: ReturnType<typeof openLog>,
  stateDir: string,
  abs: string,
  opts: { existedBefore: boolean; preSha256: string | null; postSha256: string; backupBlobRef: string | null },
) {
  appendEvent(
    db,
    "r1",
    "tool.result",
    {
      nodeId: "n1",
      tool: "write_file",
      effectClass: "file_write",
      reversibility: "reversible",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      ok: true,
      output: {
        abs,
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

describe("rollbackToCheckpoint with hook.changed", () => {
  test("restores pre-edit content after edit + janitor, and restores janitor-only changes", async () => {
    const { db, projectRoot, stateDir, registry } = setup();
    const aAbs = join(projectRoot, "a.ts");
    const bAbs = join(projectRoot, "b.ts");
    const createdAbs = join(projectRoot, "generated.ts");

    writeFileSync(aAbs, "before a\n");
    writeFileSync(bAbs, "before b\n");

    const ckpt = createCheckpoint(db, "r1", {
      label: "PRE_TURN",
      projectRoot,
      stateDir,
      registry,
    });

    const aEdited = "edited a\n";
    const aFormatted = "edited a;\n";
    const bFormatted = "before b;\n";
    const genText = "generated\n";
    const aBackup = storeBlob(stateDir, Buffer.from("before a\n"));

    writeFileSync(aAbs, aFormatted);
    writeFileSync(bAbs, bFormatted);
    writeFileSync(createdAbs, genText);

    logWrite(db, stateDir, aAbs, {
      existedBefore: true,
      preSha256: sha256Hex("before a\n"),
      postSha256: sha256Hex(aEdited),
      backupBlobRef: aBackup,
    });
    appendHookChanged(db, "r1", {
      hook: "prettier",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [
        { path: "a.ts", postSha256: sha256Hex(aFormatted) },
        { path: "b.ts", postSha256: sha256Hex(bFormatted) },
        { path: "generated.ts", postSha256: sha256Hex(genText), created: true },
      ],
    });

    const rolled = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, {
      projectRoot,
      stateDir,
      registry,
    });
    expect(rolled.ok).toBe(true);
    expect(readFileSync(aAbs, "utf8")).toBe("before a\n");
    expect(readFileSync(bAbs, "utf8")).toBe("before b\n");
    expect(existsSync(createdAbs)).toBe(false);
  });

  test("restores a file deleted by janitor and blocks if disk drifted afterwards", async () => {
    const { db, projectRoot, stateDir, registry } = setup();
    const abs = join(projectRoot, "d.ts");
    writeFileSync(abs, "original");

    const ckpt = createCheckpoint(db, "r1", {
      label: "PRE_TURN",
      projectRoot,
      stateDir,
      registry,
    });

    unlinkSync(abs);
    appendHookChanged(db, "r1", {
      hook: "clean",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [{ path: "d.ts", postSha256: null }],
    });

    writeFileSync(abs, "user recreated");
    const blocked = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, {
      projectRoot,
      stateDir,
      registry,
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain("expected absent");

    unlinkSync(abs);
    startRun(db, "r2");
    setRunStatus(db, "r2", "approved", "kernel");
    setRunStatus(db, "r2", "running", "kernel");
    writeFileSync(abs, "original");
    const ckpt2 = createCheckpoint(db, "r2", { label: "PRE_TURN", projectRoot, stateDir, registry });
    unlinkSync(abs);
    appendHookChanged(db, "r2", {
      hook: "clean",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [{ path: "d.ts", postSha256: null }],
    });
    const ok = await rollbackToCheckpoint(db, "r2", ckpt2.checkpointId, { projectRoot, stateDir, registry });
    expect(ok.ok).toBe(true);
    expect(readFileSync(abs, "utf8")).toBe("original");
  });

  test("blocks rollback on unmarked janitor-only file and leaves it alone with force", async () => {
    const { db, projectRoot, stateDir, registry } = setup();
    const bigAbs = join(projectRoot, "preexisting.bin");
    writeFileSync(bigAbs, Buffer.alloc(SNAPSHOT_MAX_BYTES + 16, 0x61));
    const ckpt = createCheckpoint(db, "r1", { label: "PRE_TURN", projectRoot, stateDir, registry });

    const shrunk = "shrunk\n";
    writeFileSync(bigAbs, shrunk);
    appendHookChanged(db, "r1", {
      hook: "fmt",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [{ path: "preexisting.bin", postSha256: sha256Hex(shrunk) }],
    });

    const blocked = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { projectRoot, stateDir, registry });
    expect(blocked.ok).toBe(false);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain("will not be removed");
    expect(existsSync(bigAbs)).toBe(true);

    const forced = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { projectRoot, stateDir, registry, force: true });
    expect(forced.ok).toBe(true);
    expect(readFileSync(bigAbs, "utf8")).toBe(shrunk);
  });

  test("blocks rollback when hook.changed exceeded 2000 files", async () => {
    const { db, projectRoot, stateDir, registry } = setup();
    writeFileSync(join(projectRoot, "a.ts"), "x");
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
    const blocked = await rollbackToCheckpoint(db, "r1", ckpt.checkpointId, { projectRoot, stateDir, registry });
    expect(blocked.ok).toBe(false);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain("exceeded 2000 files");
  });
});
