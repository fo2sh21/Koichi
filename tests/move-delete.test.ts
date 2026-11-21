import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { check } from "../src/gateway/gateway.ts";
import { runGraph } from "../src/graph/executor.ts";
import { resumeGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, DEEPSEEK, OPENCODE_GO, editPolicyOf, localProfile } from "../src/providers/profiles.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { movePathTool } from "../src/tools/move_path.ts";
import { deletePathTool } from "../src/tools/delete_path.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

let serial = 0;
function scratch(): { root: string; ext: string; stateDir: string; dbPath: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-move-delete-${process.pid}-${serial++}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const ext = join(base, "ext");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(ext, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, ext, stateDir, dbPath: join(base, "runs.db") };
}

const registry = createRegistry([...defaultRegistry().tools.values(), movePathTool, deletePathTool]);

function ctxFor(root: string, stateDir: string) {
  return { projectRoot: root, stateDir };
}

function moveManifest(from: string, to: string, verifyPaths: string[], scopedPaths?: string[]): GraphManifestSpec {
  const verifyNodes = verifyPaths.map((p, i) => ({
    id: `v${i + 1}`,
    kind: "verify" as const,
    verifier: { verifierKind: "file_hash" as const, path: p },
  }));
  const verifyEdges = verifyNodes.map((v, i) => ({
    from: i === 0 ? "a1" : `v${i}`,
    to: v.id,
    ...(i === 0 ? {} : { when: "pass" as const }),
  }));
  return {
    id: "move-manifest",
    version: "1.0.0",
    entryNodeId: "c1",
    nodes: [
      { id: "c1", kind: "checkpoint", label: "pre", ...(scopedPaths ? { paths: scopedPaths } : {}) },
      { id: "a1", kind: "act", tool: "move_path", args: { from, to } },
      ...verifyNodes,
      { id: "s1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [
      { from: "c1", to: "a1" },
      ...verifyEdges,
      { from: `v${verifyNodes.length}`, to: "s1", when: "pass" as const },
    ],
  };
}

describe("move_path gateway", () => {
  test("allows an in-project move and moves the file", () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "a.txt"), "hello-move");
    const v = check("move_path", { from: "a.txt", to: "b.txt" }, { mode: "build", projectRoot: root, stateDir, registry });
    expect(v.verdict).toBe("allow");
    expect(v.classification?.outsideWrite).toBe(false);
    const out = movePathTool.run({ from: "a.txt", to: "b.txt" }, ctxFor(root, stateDir)) as { abs: string };
    expect(out.abs.endsWith("b.txt")).toBe(true);
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("hello-move");
    expect(existsSync(join(root, "a.txt"))).toBe(false);
  });

  test("refuses an existing target without overwrite, replaces with overwrite", () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "a.txt"), "new-content");
    writeFileSync(join(root, "b.txt"), "old-content");
    const v = check("move_path", { from: "a.txt", to: "b.txt" }, { mode: "build", projectRoot: root, stateDir, registry });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("overwrite");
    expect(() => movePathTool.run({ from: "a.txt", to: "b.txt" }, ctxFor(root, stateDir))).toThrow(/overwrite/);
    movePathTool.run({ from: "a.txt", to: "b.txt", overwrite: true }, ctxFor(root, stateDir));
    expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("new-content");
    expect(existsSync(join(root, "a.txt"))).toBe(false);
  });

  test("asks outside_root when to is outside the project but inside an allowed root", () => {
    const { root, ext, stateDir } = scratch();
    writeFileSync(join(root, "a.txt"), "out-there");
    const v = check("move_path", { from: "a.txt", to: join(ext, "b.txt") }, {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
      outsideRootPolicy: { allowedRoots: [ext] },
    });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("outside_root");
    expect(v.inProjectRoot).toBe(false);
    expect(v.classification?.outsideWrite).toBe(true);
  });

  test("denies to outside the allowed roots", () => {
    const { root, ext, stateDir } = scratch();
    writeFileSync(join(root, "a.txt"), "nope");
    const v = check("move_path", { from: "a.txt", to: join(ext, "b.txt") }, {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
    });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("escapes project root");
  });

  test("refuses a secret source", () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, ".env"), "PLAIN=1");
    const v = check("move_path", { from: ".env", to: "x.txt" }, { mode: "build", projectRoot: root, stateDir, registry });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("secret");
  });

  test("refuses a symlinked source", () => {
    const { root, stateDir } = scratch();
    mkdirSync(join(root, "realdir"), { recursive: true });
    writeFileSync(join(root, "realdir", "f.txt"), "real");
    symlinkSync(join(root, "realdir"), join(root, "linkdir"), "junction");
    const v = check("move_path", { from: "linkdir", to: "x" }, { mode: "build", projectRoot: root, stateDir, registry });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toMatch(/symlink|mismatch|escape/);
  });

  test("moves a directory with its contents", () => {
    const { root, stateDir } = scratch();
    mkdirSync(join(root, "sub", "deep"), { recursive: true });
    writeFileSync(join(root, "sub", "f.txt"), "in-dir");
    writeFileSync(join(root, "sub", "deep", "g.txt"), "deep-file");
    const out = movePathTool.run({ from: "sub", to: "sub2" }, ctxFor(root, stateDir)) as {
      movedFiles: { fromAbs: string; toAbs: string }[];
      createdDirs: string[];
    };
    expect(out.movedFiles).toHaveLength(2);
    expect(out.createdDirs.length).toBeGreaterThan(0);
    expect(readFileSync(join(root, "sub2", "f.txt"), "utf8")).toBe("in-dir");
    expect(readFileSync(join(root, "sub2", "deep", "g.txt"), "utf8")).toBe("deep-file");
    expect(existsSync(join(root, "sub"))).toBe(false);
  });
});

describe("move_path rollback", () => {
  test("a checkpoint exists for both paths and rollback restores them", async () => {
    const { root, stateDir, dbPath } = scratch();
    writeFileSync(join(root, "a.txt"), "hello-move");
    const db = openLog(dbPath);
    try {
      const out = await runGraph(db, "mv-scoped", moveManifest("a.txt", "b.txt", ["b.txt"], ["a.txt", "b.txt"]), {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
      });
      expect(out.status).toBe("succeeded");
      const created = readRun(db, "mv-scoped").find((e) => e.kind === "checkpoint.created");
      expect(created).toBeDefined();
      expect((JSON.parse(created!.payload) as { fileCount: number }).fileCount).toBe(2);
      expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("hello-move");
      const rb = await rollbackToCheckpoint(db, "mv-scoped", out.state.lastCheckpointId as number, {
        projectRoot: root,
        stateDir,
        registry,
      });
      expect(rb.ok).toBe(true);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("hello-move");
      expect(existsSync(join(root, "b.txt"))).toBe(false);
    } finally {
      db.close();
    }
  });

  test("rollback restores a moved directory", async () => {
    const { root, stateDir, dbPath } = scratch();
    mkdirSync(join(root, "sub", "deep"), { recursive: true });
    writeFileSync(join(root, "sub", "f.txt"), "in-dir");
    writeFileSync(join(root, "sub", "deep", "g.txt"), "deep-file");
    const db = openLog(dbPath);
    try {
      const out = await runGraph(db, "mv-dir", moveManifest("sub", "sub2", ["sub2/f.txt", "sub2/deep/g.txt"]), {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
      });
      expect(out.status).toBe("succeeded");
      const ckptId = out.state.lastCheckpointId as number;
      const rb = await rollbackToCheckpoint(db, "mv-dir", ckptId, {
        projectRoot: root,
        stateDir,
        registry,
      });
      expect(rb.ok).toBe(true);
      expect(readFileSync(join(root, "sub", "f.txt"), "utf8")).toBe("in-dir");
      expect(readFileSync(join(root, "sub", "deep", "g.txt"), "utf8")).toBe("deep-file");
      expect(existsSync(join(root, "sub2"))).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("delete_path gateway", () => {
  test("allows deleting a file inside the project", () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "gone.txt"), "bye");
    const v = check("delete_path", { path: "gone.txt" }, { mode: "build", projectRoot: root, stateDir, registry });
    expect(v.verdict).toBe("allow");
    deletePathTool.run({ path: "gone.txt" }, ctxFor(root, stateDir));
    expect(existsSync(join(root, "gone.txt"))).toBe(false);
  });

  test("refuses a directory without recursive", () => {
    const { root, stateDir } = scratch();
    mkdirSync(join(root, "sub"), { recursive: true });
    const v = check("delete_path", { path: "sub" }, { mode: "build", projectRoot: root, stateDir, registry });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("recursive");
    expect(() => deletePathTool.run({ path: "sub" }, ctxFor(root, stateDir))).toThrow(/recursive/);
    expect(existsSync(join(root, "sub"))).toBe(true);
  });

  test("a recursive directory delete asks with always_ask_class", () => {
    const { root, stateDir } = scratch();
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "f.txt"), "x");
    const v = check("delete_path", { path: "sub", recursive: true }, {
      mode: "build",
      projectRoot: root,
      stateDir,
      registry,
    });
    expect(v.verdict).toBe("ask");
    expect(v.askScope).toBe("always_ask_class");
    expect(v.effectiveEffectClass).toBe("persistent_effect");
  });

  test("refuses the project root itself", () => {
    const { root, stateDir } = scratch();
    const v = check("delete_path", { path: "." }, { mode: "build", projectRoot: root, stateDir, registry });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("project root");
  });

  test("refuses a secret path", () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, ".env"), "PLAIN=1");
    const v = check("delete_path", { path: ".env" }, { mode: "build", projectRoot: root, stateDir, registry });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toContain("secret");
    expect(existsSync(join(root, ".env"))).toBe(true);
  });

  test("plan mode denies both tools", () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "a.txt"), "x");
    const mv = check("move_path", { from: "a.txt", to: "b.txt" }, { mode: "plan", projectRoot: root, stateDir, registry });
    expect(mv.verdict).toBe("deny");
    expect(mv.reason).toContain("plan mode");
    const del = check("delete_path", { path: "a.txt" }, { mode: "plan", projectRoot: root, stateDir, registry });
    expect(del.verdict).toBe("deny");
    expect(del.reason).toContain("plan mode");
  });
});

describe("delete_path rollback", () => {
  test("rollback restores a deleted file", async () => {
    const { root, stateDir, dbPath } = scratch();
    writeFileSync(join(root, "gone.txt"), "bye-file");
    const db = openLog(dbPath);
    try {
      const manifest: GraphManifestSpec = {
        id: "del-manifest",
        version: "1.0.0",
        entryNodeId: "c1",
        nodes: [
          { id: "c1", kind: "checkpoint", label: "pre" },
          { id: "a1", kind: "act", tool: "delete_path", args: { path: "gone.txt" } },
          { id: "s1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "c1", to: "a1" },
          { from: "a1", to: "s1" },
        ],
      };
      const out = await runGraph(db, "del-file", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
      });
      expect(out.status).toBe("paused");
      const done = await resumeGraph(db, "del-file", {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        humanApprovalId: "ack-del-file",
      });
      expect(done.status).toBe("succeeded");
      expect(existsSync(join(root, "gone.txt"))).toBe(false);
      const ckptId = done.state.lastCheckpointId as number;
      const rb = await rollbackToCheckpoint(db, "del-file", ckptId, {
        projectRoot: root,
        stateDir,
        registry,
      });
      expect(rb.ok).toBe(true);
      expect(readFileSync(join(root, "gone.txt"), "utf8")).toBe("bye-file");
    } finally {
      db.close();
    }
  });

  test("a recursive directory delete runs after approval and rollback restores it", async () => {
    const { root, stateDir, dbPath } = scratch();
    mkdirSync(join(root, "sub", "deep"), { recursive: true });
    writeFileSync(join(root, "sub", "f.txt"), "in-dir");
    writeFileSync(join(root, "sub", "deep", "g.txt"), "deep-file");
    const db = openLog(dbPath);
    try {
      const manifest: GraphManifestSpec = {
        id: "del-dir-manifest",
        version: "1.0.0",
        entryNodeId: "c1",
        nodes: [
          { id: "c1", kind: "checkpoint", label: "pre" },
          { id: "a1", kind: "act", tool: "delete_path", args: { path: "sub", recursive: true } },
          { id: "s1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "c1", to: "a1" },
          { from: "a1", to: "s1" },
        ],
      };
      const common = { mode: "build" as const, projectRoot: root, stateDir, registry };
      const paused = await runGraph(db, "del-dir", manifest, common);
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-amendment");
      const approved = await resumeGraph(db, "del-dir", { ...common, approveAmendment: true, humanApprovalId: "amend-del-dir" });
      expect(approved.status).toBe("succeeded");
      const done = approved;
      expect(existsSync(join(root, "sub"))).toBe(false);
      const ckptId = done.state.lastCheckpointId as number;
      const rb = await rollbackToCheckpoint(db, "del-dir", ckptId, {
        projectRoot: root,
        stateDir,
        registry,
      });
      expect(rb.ok).toBe(true);
      expect(readFileSync(join(root, "sub", "f.txt"), "utf8")).toBe("in-dir");
      expect(readFileSync(join(root, "sub", "deep", "g.txt"), "utf8")).toBe("deep-file");
    } finally {
      db.close();
    }
  });
});

describe("editPolicyOf", () => {
  test("local profiles default to cascade, others to exact", () => {
    expect(editPolicyOf(localProfile("http://127.0.0.1:11434/v1"))).toBe("cascade");
    expect(editPolicyOf(ANTHROPIC)).toBe("exact");
    expect(editPolicyOf(DEEPSEEK)).toBe("exact");
    expect(editPolicyOf(OPENCODE_GO)).toBe("exact");
  });

  test("an explicit editPolicy wins either way", () => {
    expect(editPolicyOf({ ...localProfile("http://127.0.0.1:11434/v1"), editPolicy: "exact" })).toBe("exact");
    expect(editPolicyOf({ ...ANTHROPIC, editPolicy: "cascade" })).toBe("cascade");
  });
});
