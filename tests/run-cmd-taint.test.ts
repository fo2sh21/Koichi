import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { findLatestPlanStateRef } from "../src/graph/engine/resume.ts";
import {
  diffWorkspaceAgainstCheckpoint,
  recordModelWrittenPaths,
  shouldCheckpointWorkspace,
  taintBlockReason,
  takePreExecCheckpoint,
} from "../src/graph/engine/model-written.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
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

function savedModelWritten(db: ReturnType<typeof openLog>, runId: string, dir: string): string[] {
  const ref = findLatestPlanStateRef(db, runId);
  expect(typeof ref).toBe("string");
  return readManifest<PersistedGraphState>(dir, ref!).modelWritten ?? [];
}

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
  const base = mkdtempSync(join(tmpdir(), "lma-runcmd-taint-"));
  dirs.push(base);
  root = join(base, "proj");
  bin = join(base, "bin");
  stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "ok.mjs"), 'require("node:fs").writeFileSync("ran-ok.txt", "ran");\n');
  writeFileSync(join(root, "probe.mjs"), 'require("node:fs").writeFileSync("ran-probe.txt", "ran");\n');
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

describe("run_cmd checkpoint eligibility", () => {
  test("a code-running command is eligible but a read-only version query is not", () => {
    expect(shouldCheckpointWorkspace(runCmdTool, { command: "node ok.mjs" }, root, undefined)).toBe(true);
    expect(shouldCheckpointWorkspace(runCmdTool, { command: "node --version" }, root, undefined)).toBe(false);
    expect(shouldCheckpointWorkspace(writeFileTool, { path: "x" }, root, undefined)).toBe(false);
  });
});

describe("run_cmd PRE_EXEC checkpoints", () => {
  test("a foreground run takes a PRE_EXEC checkpoint before its result", async () => {
    const db = openLog(":memory:");
    try {
      const m = actManifest("pre-exec", "direct", [
        { id: "act-1", kind: "act", tool: "run_cmd", args: { command: "node ok.mjs" } },
        { id: "verify-1", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "act-1", path: "ran-ok.txt", expectedSha256: RAN_SHA256 } },
        { ...stop },
      ], [
        { from: "act-1", to: "verify-1" },
        { from: "verify-1", to: "stop-1", when: "pass" },
      ]);
      const out = await runGraph(db, "pre-exec", m, graphOpts());
      expect(out.status).toBe("paused");
      expect(existsSync(join(root, "ran-ok.txt"))).toBe(true);
      const checkpoints = payloadsOf(db, "pre-exec", "checkpoint.created").filter((p) => p.label === "PRE_EXEC");
      expect(checkpoints.length).toBeGreaterThanOrEqual(1);
      const order = readRun(db, "pre-exec").map((e) => e.kind);
      expect(order.indexOf("checkpoint.created")).toBeLessThan(order.indexOf("tool.result"));
      const resumed = await resumeGraph(db, "pre-exec", {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        humanApprovalId: "h-pre-exec",
      });
      expect(resumed.status).toBe("succeeded");
    } finally {
      db.close();
    }
  });

  test("a read-only command takes no PRE_EXEC checkpoint", async () => {
    const db = openLog(":memory:");
    try {
      const m = actManifest("pre-exec-ro", "direct", [
        { id: "act-1", kind: "act", tool: "run_cmd", args: { command: "node --version" } },
        { ...stop },
      ], [{ from: "act-1", to: "stop-1" }]);
      const out = await runGraph(db, "pre-exec-ro", m, graphOpts());
      expect(out.status).not.toBe("failed");
      expect(kinds(db, "pre-exec-ro", "tool.result").filter((e) => String(payload(e).tool) === "run_cmd")).toHaveLength(1);
      expect(payloadsOf(db, "pre-exec-ro", "checkpoint.created").filter((p) => p.label === "PRE_EXEC")).toHaveLength(0);
    } finally {
      db.close();
    }
  });
});

describe("the taint rule", () => {
  const writeThenCode = (id: string, tier: "direct" | "auto"): GraphManifestSpec =>
    actManifest(id, tier, [
      { id: "w1", kind: "act", tool: "write_file", args: { path: "tainted.txt", content: "model bytes" } },
      { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "w1" } },
      { id: "w2", kind: "act", tool: "run_cmd", args: { command: "node probe.mjs" } },
      { id: "v2", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "w2", path: "ran-probe.txt", expectedSha256: RAN_SHA256 } },
      { ...stop },
    ], [
      { from: "w1", to: "v1" },
      { from: "v1", to: "w2", when: "pass" },
      { from: "w2", to: "v2" },
      { from: "v2", to: "stop-1", when: "pass" },
    ]);

  test("auto: a run_cmd that runs project code after a model write fails tainted_blocked without running", async () => {
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "tainted-auto", writeThenCode("tainted-auto", "auto"), graphOpts());
      expect(out.status).toBe("failed");
      expect(out.reason).toBe("tainted_blocked");
      expect(existsSync(join(root, "tainted.txt"))).toBe(true);
      expect(existsSync(join(root, "ran-probe.txt"))).toBe(false);
      expect(payloadsOf(db, "tainted-auto", "tool.denied").at(-1)).toMatchObject({ autoReason: "tainted_blocked" });
    } finally {
      db.close();
    }
  });

  test("auto: the same command with no prior model write runs", async () => {
    const db = openLog(":memory:");
    try {
      const m = actManifest("untainted-auto", "auto", [
        { id: "act-1", kind: "act", tool: "run_cmd", args: { command: "node ok.mjs" } },
        { id: "verify-1", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "act-1", path: "ran-ok.txt", expectedSha256: RAN_SHA256 } },
        { ...stop },
      ], [
        { from: "act-1", to: "verify-1" },
        { from: "verify-1", to: "stop-1", when: "pass" },
      ]);
      const out = await runGraph(db, "untainted-auto", m, graphOpts());
      expect(out.status).toBe("failed");
      expect(out.reason).toBe("unverified_effect");
      expect(existsSync(join(root, "ran-ok.txt"))).toBe(true);
      expect(kinds(db, "untainted-auto", "tool.denied")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("auto: a taint grant lets the run proceed", async () => {
    const classification = classifyCommand("node probe.mjs", { projectRoot: root, cwd: undefined });
    expect(classification.runsProjectCode).toBe(true);
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "tainted-grant", writeThenCode("tainted-grant", "auto"), {
        ...graphOpts(),
        projectGrants: {
          sha256: "test",
          grants: [{ tool: "run_cmd", grantKey: classification.grantKey, taint: true }],
        },
      });
      expect(out.status).toBe("failed");
      expect(out.reason).toBe("unverified_effect");
      expect(existsSync(join(root, "ran-probe.txt"))).toBe(true);
      expect(payloadsOf(db, "tainted-grant", "tool.denied").filter((p) => p.autoReason === "tainted_blocked")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("interactive: the write-then-run sequence runs without asking", async () => {
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "tainted-direct", writeThenCode("tainted-direct", "direct"), graphOpts());
      expect(out.status).not.toBe("failed");
      expect(out.reason ?? null).not.toBe("tainted_blocked");
      expect(existsSync(join(root, "ran-probe.txt"))).toBe(true);
      expect(payloadsOf(db, "tainted-direct", "tool.denied").filter((p) => p.autoReason === "tainted_blocked")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("the model-written set persists across resume and still contains the write", async () => {
    const db = openLog(":memory:");
    try {
      const m = actManifest("model-written-resume", "direct", [
        { id: "w1", kind: "act", tool: "write_file", args: { path: "mw.txt", content: "model bytes" } },
        { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "w1" } },
        { id: "a1", kind: "ask", question: "continue?" },
        { id: "w2", kind: "act", tool: "run_cmd", args: { command: "node probe.mjs" } },
        { ...stop },
      ], [
        { from: "w1", to: "v1" },
        { from: "v1", to: "a1", when: "pass" },
        { from: "a1", to: "w2" },
        { from: "w2", to: "stop-1" },
      ]);
      const first = await runGraph(db, "model-written-resume", m, graphOpts());
      expect(first.status).toBe("paused");
      const writeAbs = join(root, "mw.txt");
      expect(savedModelWritten(db, "model-written-resume", stateDir)).toContain(writeAbs);
      const resumed = await resumeGraph(db, "model-written-resume", {
        mode: "build",
        projectRoot: root,
        stateDir,
        registry,
        answer: "yes",
      });
      expect(resumed.status).not.toBe("failed");
      expect(existsSync(join(root, "ran-probe.txt"))).toBe(true);
      expect(savedModelWritten(db, "model-written-resume", stateDir)).toContain(writeAbs);
    } finally {
      db.close();
    }
  });
});

describe("recordModelWrittenPaths", () => {
  test("write, move and delete outputs join the set", () => {
    const set = new Set<string>();
    recordModelWrittenPaths(set, "write_file", join(root, "a.txt"), { abs: join(root, "a.txt") });
    recordModelWrittenPaths(set, "move_path", null, { fromAbs: join(root, "a.txt"), abs: join(root, "b.txt") });
    recordModelWrittenPaths(set, "delete_path", null, { deletedFiles: [{ abs: join(root, "b.txt") }] });
    recordModelWrittenPaths(set, "read_file", join(root, "a.txt"), {});
    expect(set.has(join(root, "a.txt"))).toBe(true);
    expect(set.has(join(root, "b.txt"))).toBe(true);
  });
});

describe("model-written diff and batch taint", () => {
  test("a file a command creates or changes shows up in the PRE_EXEC diff", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "mw-diff");
      writeFileSync(join(root, "keep.txt"), "before");
      const ref = takePreExecCheckpoint({ db, runId: "mw-diff", projectRoot: root, allowedRoots: undefined, stateDir, harnessRoot: undefined });
      writeFileSync(join(root, "keep.txt"), "after");
      writeFileSync(join(root, "fresh.txt"), "new");
      const changed = diffWorkspaceAgainstCheckpoint({ stateDir, manifestRef: ref, harnessRoot: undefined });
      expect(changed).toContain(join(root, "keep.txt"));
      expect(changed).toContain(join(root, "fresh.txt"));
      expect(changed).not.toContain(join(root, "ok.mjs"));
    } finally {
      db.close();
    }
  });

  test("a write earlier in the same batch taints a code-running command", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "mw-batch");
      const classification = classifyCommand("node probe.mjs", { projectRoot: root, cwd: undefined });
      const base = { db, runId: "mw-batch", registry, projectGrants: undefined, toolName: "run_cmd", args: { command: "node probe.mjs" }, classification, modelWrittenSize: 0 };
      expect(taintBlockReason({ ...base, landedBefore: [] })).toBeNull();
      expect(taintBlockReason({ ...base, landedBefore: [join(root, "x.txt")] })).toContain("taint grant");
    } finally {
      db.close();
    }
  });
});
