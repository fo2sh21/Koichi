import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { writeManifest } from "../src/core/state-dir.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { findExternalEdits } from "../src/core/store/external-edits.ts";
import { hashCanonicalPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-extedit-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

async function logWrite(
  db: ReturnType<typeof openLog>,
  runId: string,
  root: string,
  stateDir: string,
  rel: string,
  content: string,
): Promise<void> {
  const abs = join(root, rel);
  const out = (await writeFileTool.run({ path: rel, content }, { projectRoot: root, abs, stateDir })) as {
    abs: string;
    postSha256: string;
  };
  appendEvent(
    db,
    runId,
    "tool.result",
    {
      tool: "write_file",
      ok: true,
      effectClass: "file_write",
      reversibility: "reversible",
      targetHash: hashCanonicalPath(out.abs),
      targetManifestRef: writeManifest(stateDir, { abs: out.abs }),
      output: out,
    },
    { actor: "tool" },
  );
}

describe("findExternalEdits", () => {
  test("no base checkpoint means no edits", () => {
    const { root, stateDir } = scratch("nobase");
    writeFileSync(join(root, "a.txt"), "v0");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const now = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });
      expect(findExternalEdits(db, { registry: defaultRegistry(), runIds: ["r1"], projectRoot: root, stateDir, nowTree: now.treeRef }).paths).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("an agent write after the base is not an edit, but a later user edit is", async () => {
    const { root, stateDir } = scratch("agent-vs-user");
    writeFileSync(join(root, "a.txt"), "v0");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      await logWrite(db, "r1", root, stateDir, "a.txt", "v1");
      const nowAgent = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });
      expect(
        findExternalEdits(db, { registry: defaultRegistry(), runIds: ["r1"], projectRoot: root, stateDir, nowTree: nowAgent.treeRef }).paths,
      ).toEqual([]);
      writeFileSync(join(root, "a.txt"), "v1-user");
      const nowUser = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });
      expect(
        findExternalEdits(db, { registry: defaultRegistry(), runIds: ["r1"], projectRoot: root, stateDir, nowTree: nowUser.treeRef }).paths,
      ).toEqual(["a.txt"]);
    } finally {
      db.close();
    }
  });

  test("a user-created file, a user-deleted file, and a user edit of an untouched file are edits", () => {
    const { root, stateDir } = scratch("user-changes");
    writeFileSync(join(root, "a.txt"), "keep");
    writeFileSync(join(root, "b.txt"), "gone");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      writeFileSync(join(root, "a.txt"), "touched");
      writeFileSync(join(root, "new.txt"), "brand-new");
      rmSync(join(root, "b.txt"));
      const now = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });
      expect(
        findExternalEdits(db, { registry: defaultRegistry(), runIds: ["r1"], projectRoot: root, stateDir, nowTree: now.treeRef }).paths,
      ).toEqual(["a.txt", "b.txt", "new.txt"]);
    } finally {
      db.close();
    }
  });

  test("a file that became gitignored still exists on disk and is not an edit", () => {
    const { root, stateDir } = scratch("ignored");
    writeFileSync(join(root, "ignored.txt"), "v0");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
      const now = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });
      expect(
        findExternalEdits(db, { registry: defaultRegistry(), runIds: ["r1"], projectRoot: root, stateDir, nowTree: now.treeRef }).paths,
      ).toEqual([".gitignore"]);
    } finally {
      db.close();
    }
  });

  test("a same-size same-mtime user edit is still found", () => {
    const { root, stateDir } = scratch("statcache");
    writeFileSync(join(root, "a.txt"), "12345678");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      const st = statSync(join(root, "a.txt"));
      writeFileSync(join(root, "a.txt"), "87654321");
      utimesSync(join(root, "a.txt"), st.atime, st.mtime);
      const now = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("87654321");
      expect(
        findExternalEdits(db, { registry: defaultRegistry(), runIds: ["r1"], projectRoot: root, stateDir, nowTree: now.treeRef }).paths,
      ).toEqual(["a.txt"]);
    } finally {
      db.close();
    }
  });

  test("a rollback.completed with a newer targetTreeRef becomes the base", () => {
    const { root, stateDir } = scratch("rollback-base");
    writeFileSync(join(root, "a.txt"), "v0");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      writeFileSync(join(root, "a.txt"), "v1");
      const rolled = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });
      appendEvent(
        db,
        "r1",
        "rollback.completed",
        { checkpointId: 1, rolledBackAfterSeq: 1, targetTreeRef: rolled.treeRef, restoredPathHashes: [] },
        { actor: "kernel" },
      );
      writeFileSync(join(root, "a.txt"), "user");
      const now = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });
      const found = findExternalEdits(db, { registry: defaultRegistry(), runIds: ["r1"], projectRoot: root, stateDir, nowTree: now.treeRef });
      expect(found.baseTree).toBe(rolled.treeRef);
      expect(found.paths).toEqual(["a.txt"]);
    } finally {
      db.close();
    }
  });
});
