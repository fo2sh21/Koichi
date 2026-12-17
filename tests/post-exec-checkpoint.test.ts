import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { findExternalEdits } from "../src/core/store/external-edits.ts";
import { listTreeFiles } from "../src/core/store/diff.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
let root = "";
let bin = "";
let stateDir = "";
let savedPath: string | undefined;

const EXE = process.platform === "win32" ? ".exe" : "";
const registry = createRegistry([writeFileTool, runCmdTool]);

const RAN_SHA256 = "c8fc6bf296faa18d058b23f9a467243a6f0a176f8d2c407e9c9ea06165da95f6";

const envelope = {
  allowedTools: ["write_file", "run_cmd"],
  maxEffectClass: "persistent_effect",
  allowOutsideRoot: false,
} as const;

const stop = { id: "stop-1", kind: "stop", stopDisposition: "succeeded" } as const;

const kinds = (db: ReturnType<typeof openLog>, runId: string, kind: string) =>
  readRun(db, runId).filter((e) => e.kind === kind);
const payload = (e: { payload: string }) => JSON.parse(e.payload) as Record<string, unknown>;
const payloadsOf = (db: ReturnType<typeof openLog>, runId: string, kind: string) =>
  kinds(db, runId, kind).map((e) => payload(e));

function actManifest(id: string, tier: "direct" | "auto", nodes: GraphManifestSpec["nodes"], edges: GraphManifestSpec["edges"]): GraphManifestSpec {
  return {
    id,
    version: "1.0.0",
    tier,
    entryNodeId: nodes[0]!.id,
    planEnvelope: { ...envelope },
    nodes,
    edges,
  };
}

const graphOpts = () => ({
  mode: "build" as const,
  projectRoot: root,
  stateDir,
  registry,
  approvePlan: true as const,
});

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), "lma-postexec-"));
  dirs.push(base);
  root = join(base, "proj");
  bin = join(base, "bin");
  stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "ok.mjs"), 'require("node:fs").writeFileSync("ran-ok.txt", "ran");\n');
  writeFileSync(join(root, "fail.mjs"), 'process.exit(1);\n');
  const nodeLink = join(bin, `node${EXE}`);
  try {
    linkSync(process.execPath, nodeLink);
  } catch {
    copyFileSync(process.execPath, nodeLink);
  }
  savedPath = process.env.PATH;
  process.env.PATH = [bin, savedPath ?? ""].join(delimiter);
});

afterAll(() => {
  if (savedPath !== undefined) process.env.PATH = savedPath;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("run_cmd POST_EXEC checkpoints", () => {
  test("a foreground run takes a POST_EXEC checkpoint whose tree contains the new file", async () => {
    const db = openLog(":memory:");
    try {
      const m = actManifest("post-exec", "direct", [
        { id: "act-1", kind: "act", tool: "run_cmd", args: { command: "node ok.mjs" } },
        { id: "verify-1", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "act-1", path: "ran-ok.txt", expectedSha256: RAN_SHA256 } },
        { ...stop },
      ], [
        { from: "act-1", to: "verify-1" },
        { from: "verify-1", to: "stop-1", when: "pass" },
      ]);
      const out = await runGraph(db, "post-exec", m, graphOpts());
      expect(out.status).toBe("paused");
      expect(existsSync(join(root, "ran-ok.txt"))).toBe(true);
      const resumed = await resumeGraph(db, "post-exec", {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        humanApprovalId: "h-post-exec",
      });
      expect(resumed.status).toBe("succeeded");
      const posts = payloadsOf(db, "post-exec", "checkpoint.created").filter((p) => p.label === "POST_EXEC");
      expect(posts.length).toBeGreaterThanOrEqual(1);
      const rels = listTreeFiles(stateDir, posts[0].treeRef as string).map((f) => f.rel);
      expect(rels).toContain("ran-ok.txt");
      const now = snapshotWorkspace({ rootReal: root, stateDir, noCache: true });
      expect(
        findExternalEdits(db, { registry: defaultRegistry(), runIds: ["post-exec"], projectRoot: root, stateDir, nowTree: now.treeRef }).paths,
      ).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a failing command still gets a POST_EXEC checkpoint", async () => {
    const db = openLog(":memory:");
    try {
      const m = actManifest("post-exec-fail", "direct", [
        { id: "act-1", kind: "act", tool: "run_cmd", args: { command: "node fail.mjs" } },
        { ...stop },
      ], [{ from: "act-1", to: "stop-1" }]);
      await runGraph(db, "post-exec-fail", m, graphOpts());
      rmSync(join(root, "ran-ok.txt"), { force: true });
      const posts = payloadsOf(db, "post-exec-fail", "checkpoint.created").filter((p) => p.label === "POST_EXEC");
      expect(posts.length).toBeGreaterThanOrEqual(1);
    } finally {
      db.close();
    }
  });
});
