import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { findExternalEdits } from "../src/core/store/external-edits.ts";
import { appendHookChanged, HOOK_CHANGED_MAX_FILES } from "../src/core/store/hook-changes.ts";
import { collectLoggedWrites } from "../src/core/store/logged-writes.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

let base: string;
let count = 0;
const dbs: Array<ReturnType<typeof openLog>> = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ext-edits-hook-")));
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

function logWrite(db: ReturnType<typeof openLog>, stateDir: string, abs: string, postSha256: string) {
  appendEvent(
    db,
    "r1",
    "tool.result",
    {
      nodeId: "n1",
      tool: "write_file",
      effectClass: "file_write",
      targetHash: hashCanonicalPath(abs),
      targetManifestRef: writeManifest(stateDir, { abs }),
      ok: true,
      output: { abs, postSha256 },
    },
    { actor: "tool" },
  );
}

describe("findExternalEdits and collectLoggedWrites with hook.changed", () => {
  test("treats janitor change as logged and later user edit as external", () => {
    const { db, projectRoot, stateDir, registry } = setup();
    const aAbs = join(projectRoot, "a.ts");
    const bAbs = join(projectRoot, "b.ts");
    const delAbs = join(projectRoot, "del.ts");
    writeFileSync(aAbs, "start a\n");
    writeFileSync(bAbs, "start b\n");
    writeFileSync(delAbs, "start del\n");

    const ckpt = createCheckpoint(db, "r1", { label: "PRE_TURN", projectRoot, stateDir, registry });

    const aEdited = "edit a\n";
    const aFmt = "edit a;\n";
    const bFmt = "start b;\n";
    writeFileSync(aAbs, aFmt);
    writeFileSync(bAbs, bFmt);
    unlinkSync(delAbs);

    logWrite(db, stateDir, aAbs, sha256Hex(aEdited));
    appendHookChanged(db, "r1", {
      hook: "prettier",
      hash: "h".repeat(64),
      when: "edit",
      projectRoot,
      stateDir,
      files: [
        { path: "a.ts", postSha256: sha256Hex(aFmt) },
        { path: "b.ts", postSha256: sha256Hex(bFmt) },
        { path: "del.ts", postSha256: null },
      ],
    });

    const logged = collectLoggedWrites(db, ["r1"], ckpt.eventId, { projectRoot, stateDir, registry });
    expect(logged.writes.get(hashCanonicalPath(aAbs))?.postSha256).toBe(sha256Hex(aFmt));
    expect(logged.writes.get(hashCanonicalPath(bAbs))?.postSha256).toBe(sha256Hex(bFmt));
    expect(logged.writes.get(hashCanonicalPath(delAbs))?.postSha256).toBeNull();
    expect(logged.unknownAll).toBeUndefined();

    const snap1 = snapshotWorkspace({ rootReal: projectRoot, stateDir, noCache: true });
    expect(findExternalEdits(db, { runIds: ["r1"], projectRoot, stateDir, nowTree: snap1.treeRef, registry }).paths).toEqual([]);

    writeFileSync(aAbs, "user edited a\n");
    writeFileSync(delAbs, "user recreated\n");
    const snap2 = snapshotWorkspace({ rootReal: projectRoot, stateDir, noCache: true });
    expect(findExternalEdits(db, { runIds: ["r1"], projectRoot, stateDir, nowTree: snap2.treeRef, registry }).paths).toEqual([
      "a.ts",
      "del.ts",
    ]);
  });

  test("treats every file as unknown when hook.changed exceeded 2000 files", () => {
    const { db, projectRoot, stateDir, registry } = setup();
    const aAbs = join(projectRoot, "a.ts");
    writeFileSync(aAbs, "before");
    const ckpt = createCheckpoint(db, "r1", { label: "PRE_TURN", projectRoot, stateDir, registry });

    writeFileSync(aAbs, "after");
    logWrite(db, stateDir, aAbs, sha256Hex("after"));
    const files = Array.from({ length: HOOK_CHANGED_MAX_FILES + 2 }, (_, i) => ({
      path: `f-${i}.ts`,
      postSha256: "c".repeat(64),
    }));
    appendHookChanged(db, "r1", {
      hook: "big",
      hash: "h".repeat(64),
      when: "settled",
      projectRoot,
      stateDir,
      files,
    });

    const logged = collectLoggedWrites(db, ["r1"], ckpt.eventId, { projectRoot, stateDir, registry });
    expect(logged.unknownAll).toBe(true);
    expect(logged.writes.size).toBe(1);

    const snap = snapshotWorkspace({ rootReal: projectRoot, stateDir, noCache: true });
    expect(findExternalEdits(db, { runIds: ["r1"], projectRoot, stateDir, nowTree: snap.treeRef, registry }).paths).toEqual([]);
  });
});
