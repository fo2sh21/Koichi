import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { STATE_DIR_ENV } from "../src/core/app-name.ts";
import { createCheckpoint, rollbackToCheckpoint, type CheckpointManifest } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { MAX_BLOB_BYTES, readManifest, sha256Hex, writeManifest } from "../src/core/state-dir.ts";
import { loadCheckpointManifest } from "../src/core/store/manifest-v2.ts";
import { diffTurnSource, type TurnDiffHelpers } from "../src/daemon/diff-turn.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { containedIn, hashCanonicalPath, isSecretPath } from "../src/tools/contracts.ts";
import { writeFileTool } from "../src/tools/write_file.ts";
import { diffWorkspaceAgainstCheckpoint } from "../src/graph/engine/model-written.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-ckptv2-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

const SECRET_TEXT = `deploy token ${["sk", "abcdefgh1234567890"].join("-")} end`;

function testHelpers(): TurnDiffHelpers {
  return {
    readBoundedTextBuffer(abs: string): Buffer | null {
      let st;
      try {
        st = statSync(abs);
      } catch {
        return null;
      }
      if (!st.isFile() || st.nlink > 1 || st.size > MAX_BLOB_BYTES) return null;
      const buf = readFileSync(abs);
      if (buf.includes(0)) return null;
      return buf;
    },
    isSafeRepoRelPath(rel: string, rootReal: string, stateDir: string): boolean {
      if (rel.length === 0 || rel.startsWith("/") || isAbsolute(rel)) return false;
      if (rel.split("/").some((s) => s === ".." || s === ".git")) return false;
      const abs = resolve(rootReal, rel);
      if (!containedIn(rootReal, abs)) return false;
      if (isSecretPath(abs, stateDir)) return false;
      return true;
    },
  };
}

describe("checkpoint v2 tree snapshots", () => {
  test("a full-workspace checkpoint lands a tree, empty entries, and skipped counts", () => {
    const { root, stateDir } = scratch("lands");
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "a.txt"), "A");
    writeFileSync(join(root, "sub", "b.txt"), "B");
    writeFileSync(join(root, "secret.txt"), SECRET_TEXT);
    const bin = Buffer.from([0, 1, 2, 0, 65, 66]);
    writeFileSync(join(root, "bin.dat"), bin);
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const ck = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "v2base", projectRoot: root, stateDir });
      expect(ck.fileCount).toBe(3);
      expect(ck.worldFingerprint).toMatch(/^[0-9a-f]{64}$/);

      const raw = readManifest<CheckpointManifest>(stateDir, ck.manifestRef);
      expect(raw.entries).toEqual([]);
      expect(raw.treeRef).toBe(ck.worldFingerprint);
      expect(raw.harnessRoot).toBeNull();
      expect(raw.skipped).toEqual({
        large: [],
        secret: ["secret.txt"],
        counts: { large: 0, secret: 1, ignored: 0 },
      });

      const row = db.query("SELECT tree_ref, skipped, trigger FROM checkpoints WHERE id = ?").get(ck.checkpointId) as {
        tree_ref: string;
        skipped: string;
        trigger: string;
      };
      expect(row.tree_ref).toBe(ck.worldFingerprint);
      expect(JSON.parse(row.skipped)).toEqual(raw.skipped);
      expect(row.trigger).toBe("NAMED");

      const created = readRun(db, "r1").find((e) => e.kind === "checkpoint.created")!;
      const payload = JSON.parse(created.payload) as { treeRef?: string; fileCount?: number; manifestRef?: string };
      expect(payload.treeRef).toBe(ck.worldFingerprint);
      expect(payload.fileCount).toBe(3);
      expect(payload.manifestRef).toBe(ck.manifestRef);

      const loaded = loadCheckpointManifest(stateDir, ck.manifestRef);
      expect(loaded.entries.map((e) => e.abs)).toEqual([join(root, "a.txt"), join(root, "bin.dat"), join(root, "sub", "b.txt")]);
      for (const entry of loaded.entries) {
        expect(entry.existed).toBe(true);
        expect(entry.blobRef).toBe(entry.sha256);
        expect(entry.sha256).toBe(sha256Hex(readFileSync(entry.abs)));
      }

      writeFileSync(join(root, "a.txt"), "A2");
      expect(diffWorkspaceAgainstCheckpoint({ stateDir, manifestRef: ck.manifestRef, harnessRoot: undefined })).toEqual([
        join(root, "a.txt"),
      ]);
    } finally {
      db.close();
    }
  });

  test("a scoped checkpoint stays on flat files", () => {
    const { root, stateDir } = scratch("scoped");
    writeFileSync(join(root, "a.txt"), "A");
    writeFileSync(join(root, "b.txt"), "B");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const ck = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "scoped", projectRoot: root, stateDir, paths: ["a.txt"] });
      const raw = readManifest<CheckpointManifest>(stateDir, ck.manifestRef);
      expect(raw.treeRef).toBeUndefined();
      expect(raw.scopedToPaths).toBe(true);
      expect(raw.entries).toHaveLength(1);
      const row = db.query("SELECT tree_ref FROM checkpoints WHERE id = ?").get(ck.checkpointId) as {
        tree_ref: string | null;
      };
      expect(row.tree_ref).toBeNull();
    } finally {
      db.close();
    }
  });

  test("a full-workspace checkpoint works with undefined stateDir", () => {
    const { root } = scratch("nostate");
    writeFileSync(join(root, "a.txt"), "A");
    const envState = mkdtempSync(join(tmpdir(), "lma-ckptv2-envstate-"));
    dirs.push(envState);
    const prev = process.env[STATE_DIR_ENV];
    process.env[STATE_DIR_ENV] = envState;
    try {
      const db = openLog(":memory:");
      try {
        startRun(db, "r1");
        const ck = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "envstate", projectRoot: root });
        expect(ck.fileCount).toBe(1);
        const raw = readManifest<CheckpointManifest>(undefined, ck.manifestRef);
        expect(raw.treeRef).toBe(ck.worldFingerprint);
        expect(loadCheckpointManifest(undefined, ck.manifestRef).entries).toHaveLength(1);
      } finally {
        db.close();
      }
    } finally {
      if (prev === undefined) delete process.env[STATE_DIR_ENV];
      else process.env[STATE_DIR_ENV] = prev;
    }
  });

  test("loadCheckpointManifest captures binaries and 2MB files but excludes secrets, node_modules, and gitignored files", () => {
    const { root, stateDir } = scratch("expand");
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(root, "a.txt"), "A");
    writeFileSync(join(root, "bin.dat"), Buffer.from([0, 1, 2, 0, 65, 66]));
    writeFileSync(join(root, "big.bin"), Buffer.alloc(2 * 1024 * 1024, 7));
    writeFileSync(join(root, "secret.txt"), SECRET_TEXT);
    writeFileSync(join(root, "ignored.txt"), "ignored");
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "skip");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const ck = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "exp", projectRoot: root, stateDir });
      expect(ck.fileCount).toBe(4);
      const raw = readManifest<CheckpointManifest>(stateDir, ck.manifestRef);
      expect(raw.entries).toEqual([]);
      expect(raw.skipped).toEqual({
        large: [],
        secret: ["secret.txt"],
        counts: { large: 0, secret: 1, ignored: 1 },
      });
      const loaded = loadCheckpointManifest(stateDir, ck.manifestRef);
      expect(loaded.entries.map((e) => e.abs)).toEqual(
        [".gitignore", "a.txt", "big.bin", "bin.dat"].map((n) => join(root, n)),
      );
      for (const entry of loaded.entries) {
        expect(entry.existed).toBe(true);
        expect(entry.blobRef).toBe(entry.sha256);
        expect(entry.sha256).toBe(sha256Hex(readFileSync(entry.abs)));
      }
    } finally {
      db.close();
    }
  });

  test("an external edit to an unrelated tracked file blocks rollback with the drift message", async () => {
    const { root, stateDir } = scratch("drift");
    const a = join(root, "a.txt");
    const b = join(root, "b.txt");
    writeFileSync(a, "v0");
    writeFileSync(b, "B0");
    const db = openLog(":memory:");
    try {
      startRun(db, "r2");
      const ck = createCheckpoint(db, "r2", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      const out = await writeFileTool.run({ path: "a.txt", content: "v1" }, { projectRoot: root, abs: a, stateDir });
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
          targetManifestRef: writeManifest(stateDir, { abs: a }),
          output: out,
        },
        { actor: "tool" },
      );
      writeFileSync(b, "B-external");
      const res = await rollbackToCheckpoint(db, "r2", ck.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res).toMatchObject({ ok: false, blocked: true });
      expect(String((res as { reason?: unknown }).reason ?? "")).toContain("externally modified");
      expect(readRun(db, "r2").some((e) => e.kind === "rollback.blocked")).toBe(true);
      expect(readFileSync(a, "utf8")).toBe("v1");
    } finally {
      db.close();
    }
  });

  test("a harnessRoot checkpoint diffs only real changes without a caller harness root", () => {
    const { root, stateDir } = scratch("harness");
    const harness = join(root, "harness");
    mkdirSync(harness, { recursive: true });
    writeFileSync(join(root, "change.txt"), "before");
    writeFileSync(join(harness, "h.txt"), "h0");
    const db = openLog(":memory:");
    try {
      startRun(db, "t1");
      const ck = createCheckpoint(db, "t1", { registry: defaultRegistry(),
        label: "PRE_TURN",
        projectRoot: root,
        stateDir,
        harnessRoot: harness,
      });
      expect(ck.fileCount).toBe(1);
      startRun(db, "ses");
      db.exec("INSERT INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', 't1', 1)");
      writeFileSync(join(root, "change.txt"), "after");
      writeFileSync(join(harness, "h.txt"), "h1");
      const deps = { catalog: defaultCatalog(), db, stateDir } as unknown as SessionDeps;
      const diffs = diffTurnSource(root, deps, "ses", undefined, testHelpers());
      expect(diffs.map((d) => [d.path, d.status])).toEqual([["change.txt", "modified"]]);
      expect(
        diffWorkspaceAgainstCheckpoint({ stateDir, manifestRef: ck.manifestRef, harnessRoot: undefined }),
      ).toEqual([join(root, "change.txt")]);
    } finally {
      db.close();
    }
  });

  test("rollback restores the tool-written file when a snapshot-missing sibling subtree was deleted", async () => {
    const { base, root, stateDir } = scratch("rollback");
    const db = openLog(join(base, "harness.db"));
    try {
      startRun(db, "r2");
      const a = join(root, "a.txt");
      writeFileSync(a, "v0");
      const ck = createCheckpoint(db, "r2", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });

      const out = await writeFileTool.run({ path: "a.txt", content: "v1" }, { projectRoot: root, abs: a, stateDir });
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
          targetManifestRef: writeManifest(stateDir, { abs: a }),
          output: out,
        },
        { actor: "tool" },
      );

      mkdirSync(join(root, "sub"), { recursive: true });
      writeFileSync(join(root, "sub", "sib.txt"), "sibling");
      rmSync(join(root, "sub"), { recursive: true, force: true });

      const res = await rollbackToCheckpoint(db, "r2", ck.checkpointId, { registry: defaultRegistry(), projectRoot: root, stateDir });
      expect(res.ok).toBe(true);
      expect(readFileSync(a, "utf8")).toBe("v0");
    } finally {
      db.close();
    }
  });

  test("diffWorkspaceAgainstCheckpoint on v2 reports exactly the changed, added, and deleted files", () => {
    const { root, stateDir } = scratch("exact");
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(root, "keep.txt"), "keep");
    writeFileSync(join(root, "change.txt"), "before");
    writeFileSync(join(root, "gone.txt"), "gone");
    writeFileSync(join(root, "node_modules", "pkg", "index.js"), "v0");
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const ck = createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "c0", projectRoot: root, stateDir });
      writeFileSync(join(root, "change.txt"), "after");
      rmSync(join(root, "gone.txt"));
      writeFileSync(join(root, "new.txt"), "new");
      writeFileSync(join(root, "node_modules", "pkg", "index.js"), "v1");
      expect(
        diffWorkspaceAgainstCheckpoint({ stateDir, manifestRef: ck.manifestRef, harnessRoot: undefined }),
      ).toEqual([join(root, "change.txt"), join(root, "gone.txt"), join(root, "new.txt")]);
    } finally {
      db.close();
    }
  });
});
