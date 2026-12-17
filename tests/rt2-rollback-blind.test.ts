import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { writeManifest } from "../src/core/state-dir.ts";
import { findExternalEdits, recordExternalEditCheckpoint } from "../src/core/store/external-edits.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

test("#181: a user edit after a model-path rollback is still seen as an external edit", async () => {
  const s = scratch("rt2-181");
  const a = join(s.root, "a.txt");
  writeFileSync(a, "v0");
  const db = openLog(s.dbPath);
  try {
    startRun(db, "r2");
    const ck = createCheckpoint(db, "r2", { registry: defaultRegistry(), label: "c0", projectRoot: s.root, stateDir: s.stateDir });
    const out = await writeFileTool.run({ path: "a.txt", content: "v1" }, { projectRoot: s.root, abs: a, stateDir: s.stateDir });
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
        targetManifestRef: writeManifest(s.stateDir, { abs: a }),
        output: out,
      },
      { actor: "tool" },
    );
    const res = await rollbackToCheckpoint(db, "r2", ck.checkpointId, { registry: defaultRegistry(), projectRoot: s.root, stateDir: s.stateDir });
    expect(res.ok).toBe(true);
    const check = () =>
      findExternalEdits(db, { registry: defaultRegistry(),
        runIds: ["r2"],
        projectRoot: s.root,
        stateDir: s.stateDir,
        nowTree: snapshotWorkspace({ rootReal: s.root, stateDir: s.stateDir, noCache: true }).treeRef,
      }).paths;
    expect(check()).toEqual([]);
    writeFileSync(a, "user edit one");
    const snapshot = snapshotWorkspace({ rootReal: s.root, stateDir: s.stateDir, noCache: true });
    recordExternalEditCheckpoint(db, "r2", { rootReal: s.root, stateDir: s.stateDir, snapshot, paths: ["a.txt"] });
    writeFileSync(a, "user edit two");
    expect(check()).toEqual(["a.txt"]);
  } finally {
    db.close();
  }
});
