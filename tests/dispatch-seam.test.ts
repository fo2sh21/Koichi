import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callerOf } from "../src/core/caller.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { projectedTranscript, verifyProjections } from "../src/core/projections.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { dispatchSingleTool } from "../src/graph/engine/dispatch.ts";
import { dispatchScriptCall } from "../src/graph/engine/dispatch-seam.ts";
import { findLatestPlanStateRef } from "../src/graph/engine/resume.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { evaluatePlanGate } from "../src/graph/gate.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import { resumeGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { writeFileTool } from "../src/tools/write_file.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const registry = createRegistry([readFileTool, writeFileTool]);

function manifest(): GraphManifestSpec {
  return {
    id: "seam-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    planEnvelope: {
      allowedTools: ["read_file", "write_file"],
      maxEffectClass: "persistent_effect",
      allowOutsideRoot: true,
    },
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "file_write", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function setupRc(runId: string, optsOver: Partial<GraphExecutorOptions> = {}) {
  const base = join(tmpdir(), `lma-seam-${process.pid}-${runId}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  const db = openLog(":memory:");
  startRun(db, runId);
  const spec = manifest();
  const desugared = desugarManifest(spec, { projectRoot: root, registry });
  expect(evaluatePlanGate(db, runId, desugared, { registry })).toEqual({ status: "approved" });
  const persisted: PersistedGraphState = {
    runId,
    manifest: spec,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: {
      currentNodeId: null,
      frames: [],
      stateEntries: [],
      observations: [],
      trackedPaths: [],
      consecutiveFailures: 0,
      callHistory: [],
      repairCounts: [],
      pendingProposal: null,
    },
  };
  const opts: GraphExecutorOptions = {
    mode: "build",
    projectRoot: root,
    stateDir,
    registry,
    repeatedCallWarn: 99,
    repeatedCallPause: 99,
    ...optsOver,
  };
  return { root, stateDir, db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

const evts = (db: ReturnType<typeof openLog>, runId: string, kind: string) =>
  readRun(db, runId).filter((e) => e.kind === kind);
const payloads = (db: ReturnType<typeof openLog>, runId: string, kind: string) =>
  evts(db, runId, kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);

function modelRead(rc: RunContext, toolCallId: string) {
  return dispatchSingleTool(rc, "loop-1", "read_file", { path: "a.txt" }, undefined, undefined, [], null, undefined, undefined, undefined, undefined, undefined, toolCallId);
}

describe("dispatch seam: caller on script calls", () => {
  test("script read_file matches a model call and carries caller with no transcript items", async () => {
    const { db, rc } = setupRc("seam-parity");
    try {
      const script = await dispatchScriptCall(rc, "loop-1", "read_file", { path: "a.txt" }, "script-1");
      expect(script.result.ok).toBe(true);
      expect(script.earlyReturn).toBeUndefined();
      expect(rc.currentCaller).toBeUndefined();
      const model = await modelRead(rc, "m-1");
      expect(model.result.ok).toBe(true);
      const proposed = payloads(db, "seam-parity", "tool.proposed");
      expect(proposed).toHaveLength(2);
      expect(proposed[0]).toMatchObject({ nodeId: "loop-1", tool: "read_file", caller: { kind: "script", callId: "script-1" } });
      expect("caller" in proposed[1]!).toBe(false);
      expect(Object.keys(proposed[0]!).filter((k) => k !== "caller").sort()).toEqual(Object.keys(proposed[1]!).sort());
      const results = payloads(db, "seam-parity", "tool.result");
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ tool: "read_file", ok: true, caller: { kind: "script", callId: "script-1" } });
      expect("caller" in results[1]!).toBe(false);
      expect(Object.keys(results[0]!).filter((k) => k !== "caller").sort()).toEqual(Object.keys(results[1]!).sort());
      expect(results[0]!.output).toEqual(results[1]!.output);
      expect(evts(db, "seam-parity", "tool.approved")).toHaveLength(2);
      expect(callerOf(proposed[0])).toEqual({ kind: "script", callId: "script-1" });
      expect(callerOf(proposed[1])).toEqual({ kind: "model" });
      expect(callerOf(results[0])).toEqual({ kind: "script", callId: "script-1" });
      const items = projectedTranscript(db, "seam-parity").map((r) => loadTranscriptItem(db, r.blob_ref));
      const toolResults = items.filter((i) => i.kind === "tool_result");
      expect(toolResults).toHaveLength(1);
      expect(toolResults[0]).toMatchObject({ toolCallId: "m-1" });
      expect(verifyProjections(db, "seam-parity").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("plan mode denies a script write with caller on proposed and nothing runs", async () => {
    const { db, rc, root } = setupRc("seam-deny", { mode: "plan" });
    try {
      const out = await dispatchScriptCall(rc, "loop-1", "write_file", { path: "b.txt", content: "x" }, "script-2");
      expect(out.result.ok).toBe(false);
      expect(out.earlyReturn).toBeUndefined();
      expect(rc.currentCaller).toBeUndefined();
      expect(existsSync(join(root, "b.txt"))).toBe(false);
      const proposed = payloads(db, "seam-deny", "tool.proposed");
      expect(proposed).toHaveLength(1);
      expect(proposed[0]).toMatchObject({ tool: "write_file", caller: { kind: "script", callId: "script-2" } });
      expect(callerOf(proposed[0])).toEqual({ kind: "script", callId: "script-2" });
      expect(evts(db, "seam-deny", "tool.denied")).toHaveLength(1);
      expect(evts(db, "seam-deny", "tool.result")).toHaveLength(0);
      expect(verifyProjections(db, "seam-deny").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("script outside-root write pauses with caller in pending and resumes with caller on result", async () => {
    const ext = join(tmpdir(), `lma-seam-ext-${process.pid}-${Date.now()}`);
    dirs.push(ext);
    mkdirSync(ext, { recursive: true });
    const { db, rc, root, stateDir } = setupRc("seam-pause", { outsideRootPolicy: { allowedRoots: [ext] } });
    try {
      const target = join(ext, "x.txt");
      const out = await dispatchScriptCall(rc, "loop-1", "write_file", { path: target, content: "seam" }, "script-3");
      expect(out.result.ok).toBe(false);
      expect(out.result.paused).toBe(true);
      expect(out.earlyReturn?.status).toBe("paused");
      expect(rc.currentCaller).toBeUndefined();
      const proposed = payloads(db, "seam-pause", "tool.proposed");
      expect(proposed).toHaveLength(1);
      expect(proposed[0]).toMatchObject({ tool: "write_file", caller: { kind: "script", callId: "script-3" } });
      const planRef = findLatestPlanStateRef(db, "seam-pause");
      expect(typeof planRef).toBe("string");
      const saved = readManifest<PersistedGraphState>(stateDir, planRef!);
      expect(saved.cursor.pendingProposal).toMatchObject({ tool: "write_file", caller: { kind: "script", callId: "script-3" } });
      const provider = createStubProvider([stubTurn({ text: "done" })]);
      const resumed = await resumeGraph(db, "seam-pause", {
        mode: "build",
        projectRoot: root,
        outsideRootPolicy: { allowedRoots: [ext] },
        stateDir,
        provider,
        registry,
        humanApprovalId: "h-seam-1",
      });
      expect(resumed.status).toBe("paused");
      expect(resumed.pauseReason).toBe("awaiting-ask");
      const confirmed = await resumeGraph(db, "seam-pause", {
        mode: "build",
        projectRoot: root,
        outsideRootPolicy: { allowedRoots: [ext] },
        stateDir,
        provider,
        registry,
        humanApprovalId: "h-seam-2",
      });
      expect(confirmed.status).toBe("succeeded");
      expect(existsSync(target)).toBe(true);
      const results = payloads(db, "seam-pause", "tool.result");
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ tool: "write_file", ok: true, caller: { kind: "script", callId: "script-3" } });
      expect(verifyProjections(db, "seam-pause").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("later model calls write no caller after a script call, even when the script dispatch throws", async () => {
    const { db, rc } = setupRc("seam-clear");
    try {
      const script = await dispatchScriptCall(rc, "loop-1", "read_file", { path: "a.txt" }, "script-4");
      expect(script.result.ok).toBe(true);
      await expect(dispatchScriptCall(rc, "loop-1", "read_file", { path: "a.txt", marker: () => {} }, "script-5")).rejects.toThrow();
      expect(rc.currentCaller).toBeUndefined();
      const model = await modelRead(rc, "m-4");
      expect(model.result.ok).toBe(true);
      const proposed = payloads(db, "seam-clear", "tool.proposed");
      expect(proposed.filter((p) => !("caller" in p))).toHaveLength(1);
      const results = payloads(db, "seam-clear", "tool.result");
      expect(results.filter((p) => !("caller" in p))).toHaveLength(1);
      expect(verifyProjections(db, "seam-clear").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("empty callId throws and callerOf defaults to model", async () => {
    const { db, rc } = setupRc("seam-caller");
    try {
      await expect(dispatchScriptCall(rc, "loop-1", "read_file", { path: "a.txt" }, "")).rejects.toThrow("non-empty callId");
      expect(rc.currentCaller).toBeUndefined();
      expect(evts(db, "seam-caller", "tool.proposed")).toHaveLength(0);
      expect(callerOf({})).toEqual({ kind: "model" });
      expect(callerOf({ caller: { kind: "model" } })).toEqual({ kind: "model" });
      expect(callerOf({ caller: { kind: "script", callId: "x" } })).toEqual({ kind: "script", callId: "x" });
      expect(callerOf({ caller: { kind: "script", callId: "" } })).toEqual({ kind: "model" });
      expect(verifyProjections(db, "seam-caller").ok).toBe(true);
    } finally {
      db.close();
    }
  });
});
