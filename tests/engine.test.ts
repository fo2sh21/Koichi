import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, appendEventGuarded, GuardRejected, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { readManifest, writeManifest } from "../src/core/state-dir.ts";
import { readPersistedState } from "../src/graph/engine/resume.ts";
import { resumeGraph, runGraph, type PersistedGraphState } from "../src/graph/executor.ts";
import { buildDirectGraph, hydrateGraphNode, type GraphManifestSpec, type GraphNodeSpec, type LoopNode, type LoopStepInput } from "../src/graph/nodes.ts";
import type { SealedNodeRuntime } from "../src/graph/runtime.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "lma-engine-")));
  dirs.push(d);
  return d;
}

function latestPlanBlob(db: ReturnType<typeof openLog>, runId: string, stateDir: string): PersistedGraphState {
  const ev = readRun(db, runId).filter((e) => e.kind === "plan.state").at(-1)!;
  return readManifest<PersistedGraphState>(stateDir, (JSON.parse(ev.payload) as { planRef: string }).planRef);
}

function fakeRt(state: Record<string, unknown>, turn: Record<string, unknown> = {}): SealedNodeRuntime {
  return {
    readState: () => state,
    setState: (k: string, v: unknown) => {
      state[k] = v;
    },
    proposeModelTurn: async () => turn,
  } as unknown as SealedNodeRuntime;
}

describe("NodeStep: LoopNode decisions (the interpreter owns the loop)", () => {
  const term = { op: "eq" as const, path: "done", value: true };
  const loop = (spec: Partial<GraphNodeSpec> = {}) =>
    hydrateGraphNode({ id: "L", kind: "loop", maxIterations: 3, terminationCondition: term, ...spec } as GraphNodeSpec) as LoopNode;
  const input = (over: Partial<LoopStepInput>): LoopStepInput => ({ phase: "begin", iteration: 0, maxIterations: 3, hasBody: false, ...over });

  test("begin: exhausted, terminated, resumed body skips the pre-check, body vs inline", async () => {
    expect(await loop().step(input({ iteration: 3 }), fakeRt({}))).toEqual({ kind: "loopExit" });
    expect(await loop().step(input({}), fakeRt({ done: true }))).toEqual({ kind: "loopExit" });
    expect(await loop().step(input({ hasBody: true, resumedBodyNodeId: "b" }), fakeRt({ done: true }))).toEqual({ kind: "enterBody" });
    expect(await loop().step(input({ hasBody: true }), fakeRt({}))).toEqual({ kind: "enterBody" });
    expect(await loop().step(input({}), fakeRt({}))).toEqual({ kind: "inlineTurn" });
  });

  test("turn: early outcome, completed (sets done), continue, last iteration", async () => {
    expect(await loop().step(input({ phase: "turn" }), fakeRt({}, { earlyOutcome: "paused" }))).toEqual({ kind: "outcome", outcome: "paused" });
    const st: Record<string, unknown> = {};
    expect(await loop().step(input({ phase: "turn" }), fakeRt(st, { stopReason: "completed" }))).toEqual({ kind: "loopExit" });
    expect(st.done).toBe(true);
    expect(await loop().step(input({ phase: "turn" }), fakeRt({}, { stopReason: "continue" }))).toEqual({ kind: "loopIterate", willTerminate: false });
    expect(await loop().step(input({ phase: "turn", iteration: 2 }), fakeRt({}, {}))).toEqual({ kind: "loopIterate", willTerminate: true });
  });

  test("after and finish: termination, exhaustion, clean exit", async () => {
    expect(await loop().step(input({ phase: "after" }), fakeRt({ done: true }))).toEqual({ kind: "loopExit" });
    expect(await loop().step(input({ phase: "after" }), fakeRt({}))).toEqual({ kind: "loopIterate", willTerminate: false });
    expect(await loop().step(input({ phase: "finish", iteration: 3 }), fakeRt({}))).toEqual({ kind: "loopExhausted", maxIterations: 3 });
    expect(await loop().step(input({ phase: "finish", iteration: 3 }), fakeRt({ done: true }))).toEqual({ kind: "next", edge: "always" });
    expect(await loop({ terminationCondition: undefined }).step(input({ phase: "finish", iteration: 3 }), fakeRt({}))).toEqual({ kind: "next", edge: "always" });
  });

  test("LoopNode.execute refuses: loops run only through the interpreter", () => {
    expect(() => loop().execute({}, fakeRt({}))).toThrow(/step\(\)/);
  });

  test("other kinds step through execute: edge selector or outcome", async () => {
    const cond = hydrateGraphNode({ id: "c", kind: "condition", condition: term } as GraphNodeSpec);
    expect(await cond.step({}, fakeRt({ done: true }))).toEqual({ kind: "next", edge: "true" });
    expect(await cond.step({}, fakeRt({}))).toEqual({ kind: "next", edge: "false" });
    const ask = hydrateGraphNode({ id: "a", kind: "ask", question: "q" } as GraphNodeSpec);
    const askRt = { ask: async () => ({ earlyOutcome: "paused-ask" }) } as unknown as SealedNodeRuntime;
    expect(await ask.step({}, askRt)).toEqual({ kind: "outcome", outcome: "paused-ask" });
  });
});

describe("#10b loop frames are keyed by pathId", () => {
  test("nested loops sharing a node id resume into their own frames", async () => {
    const root = join(tmp(), "proj");
    const stateDir = join(tmp(), "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const manifest = {
      id: "nested-same-id",
      version: "1.0.0",
      tier: "direct" as const,
      entryNodeId: "loop-1",
      nodes: [
        {
          id: "loop-1",
          kind: "loop" as const,
          maxIterations: 1,
          bodyEntryNodeId: "loop-1",
          bodyNodes: [
            {
              id: "loop-1",
              kind: "loop" as const,
              maxIterations: 1,
              bodyEntryNodeId: "ask-1",
              bodyNodes: [
                { id: "ask-1", kind: "ask" as const, question: "continue?" },
                { id: "c-1", kind: "condition" as const, condition: { op: "eq" as const, path: "x", value: 1 } },
              ],
              bodyEdges: [{ from: "ask-1", to: "c-1" }],
            },
          ],
        },
        { id: "stop-1", kind: "stop" as const, stopDisposition: "succeeded" as const },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    } as GraphManifestSpec;
    const db = openLog(":memory:");
    try {
      const common = { mode: "build" as const, projectRoot: root, stateDir };
      const paused = await runGraph(db, "nested", manifest, common);
      expect(paused.pauseReason).toBe("awaiting-ask");
      const frames = latestPlanBlob(db, "nested", stateDir).cursor.frames;
      expect(frames.map((f) => f.pathId)).toEqual(["loop-1", "loop-1.body.loop-1"]);
      const done = await resumeGraph(db, "nested", { ...common, answer: "yes" });
      expect(done.reason).toBeUndefined();
      expect(done.status).toBe("succeeded");
    } finally {
      db.close();
    }
  });

  test("frames written before pathId existed still match by node id", async () => {
    const root = join(tmp(), "proj");
    const stateDir = join(tmp(), "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const manifest = {
      id: "legacy-frame",
      version: "1.0.0",
      tier: "direct" as const,
      entryNodeId: "loop-1",
      nodes: [
        {
          id: "loop-1",
          kind: "loop" as const,
          maxIterations: 1,
          bodyEntryNodeId: "ask-1",
          bodyNodes: [
            { id: "ask-1", kind: "ask" as const, question: "continue?" },
            { id: "c-1", kind: "condition" as const, condition: { op: "eq" as const, path: "x", value: 1 } },
          ],
          bodyEdges: [{ from: "ask-1", to: "c-1" }],
        },
        { id: "stop-1", kind: "stop" as const, stopDisposition: "succeeded" as const },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    } as GraphManifestSpec;
    const db = openLog(":memory:");
    try {
      const common = { mode: "build" as const, projectRoot: root, stateDir };
      expect((await runGraph(db, "legacy", manifest, common)).pauseReason).toBe("awaiting-ask");
      const ev = readRun(db, "legacy").filter((e) => e.kind === "plan.state").at(-1)!;
      const ref = (JSON.parse(ev.payload) as { planRef: string }).planRef;
      const blob = readManifest<PersistedGraphState>(stateDir, ref);
      const stripped = { ...blob, cursor: { ...blob.cursor, frames: blob.cursor.frames.map(({ pathId: _p, ...f }) => f) } };
      appendEvent(db, "legacy", "plan.state", { planRef: writeManifest(stateDir, stripped) }, { actor: "kernel" });
      const done = await resumeGraph(db, "legacy", { ...common, answer: "yes" });
      expect(done.status).toBe("succeeded");
    } finally {
      db.close();
    }
  });
});

describe("#9a amendments may not widen pinned constraints", () => {
  const parent = (constraints: GraphManifestSpec["constraints"] = [{ id: "c1", maxFiles: 1 }], maxNodes = 6): GraphManifestSpec => ({
    id: "c-parent",
    version: "1.0.0",
    tier: "plan",
    entryNodeId: "reason-emit",
    planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read" },
    constraints,
    nodes: [
      {
        id: "reason-emit",
        kind: "reason",
        maxSurface: { maxNodes, maxEdges: 6, maxDepth: 2, allowedTools: ["read_file"], maxEffectClass: "read" },
      },
      { id: "st", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "reason-emit", to: "st" }],
  });
  const emitter = (constraints: GraphManifestSpec["constraints"]) => async () => ({
    stopReason: "completed" as const,
    emitSubgraph: {
      id: "sub",
      version: "1.0.0",
      tier: "plan" as const,
      entryNodeId: "s-cond",
      constraints,
      nodes: [
        { id: "s-cond", kind: "condition" as const, condition: { op: "eq" as const, path: "x", value: 1 } },
        { id: "s-stop", kind: "stop" as const, stopDisposition: "succeeded" as const },
      ],
      edges: [{ from: "s-cond", to: "s-stop" }],
    },
  });
  const setup = () => {
    const root = join(tmp(), "proj");
    const stateDir = join(tmp(), "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    return { mode: "build" as const, projectRoot: root, stateDir, approvePlan: true };
  };

  test("an emitted subgraph that widens a pinned constraint is rejected", async () => {
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "widen", parent(), { ...setup(), provider: scripted(emitter([{ id: "c1", maxFiles: 5 }])) });
      expect(out.status).toBe("failed");
      expect(out.reason).toBe("amendment_rejected");
      expect(readRun(db, "widen").some((e) => e.kind === "subgraph.emitted")).toBe(false);
    } finally {
      db.close();
    }
  });

  test("a subgraph that only adds or narrows constraints still runs", async () => {
    const db = openLog(":memory:");
    try {
      const out = await runGraph(db, "narrow", parent(), {
        ...setup(),
        provider: scripted(emitter([{ id: "c1", maxFiles: 1, noDestructive: true }, { id: "c2", projectRootOnly: true }])),
      });
      expect(out.status).toBe("succeeded");
      expect(readRun(db, "narrow").some((e) => e.kind === "subgraph.emitted")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("approving a pending amendment that widens a constraint pinned since it was proposed fails the run", async () => {
    const db = openLog(":memory:");
    try {
      const common = setup();
      const paused = await runGraph(db, "pend", parent([], 1), { ...common, provider: scripted(emitter([{ id: "c1", maxFiles: 9 }])) });
      expect(paused.pauseReason).toBe("awaiting-amendment");
      appendEvent(db, "pend", "constraint.pinned", { constraint: { id: "c1", maxFiles: 1 } }, { actor: "kernel" });
      const res = await resumeGraph(db, "pend", { ...common, approveAmendment: true, humanApprovalId: "p1" });
      expect(res.status).toBe("failed");
      expect(res.reason).toBe("amendment_rejected");
    } finally {
      db.close();
    }
  });
});

describe("#5a guarded append: the check and the write share one transaction", () => {
  test("another connection cannot commit while the guard runs; a rejection writes nothing", () => {
    const path = join(tmp(), "runs.db");
    const db = openLog(path);
    const other = openLog(path);
    try {
      other.exec("PRAGMA busy_timeout = 0");
      startRun(db, "g");
      let otherWriteError = "";
      appendEventGuarded(db, "g", "note", {}, { actor: "kernel" }, () => {
        try {
          startRun(other, "intruder");
        } catch (e) {
          otherWriteError = e instanceof Error ? e.message : String(e);
        }
        return null;
      });
      expect(otherWriteError).toMatch(/locked|busy/i);
      const before = readRun(db, "g").length;
      expect(() => appendEventGuarded(db, "g", "note", {}, { actor: "kernel" }, () => "fence lost")).toThrow(GuardRejected);
      expect(readRun(db, "g").length).toBe(before);
      startRun(other, "after");
    } finally {
      other.close();
      db.close();
    }
  });

  test("a status change committed before the result is caught inside the result transaction", async () => {
    const base = tmp();
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(join(base, "runs.db"));
    try {
      const out = await runGraph(db, "st", buildDirectGraph({ id: "st", tool: "write_file", args: { path: "a.txt", content: "x" } }), {
        mode: "build",
        projectRoot: root,
        stateDir,
        approvePlan: true,
        beforeToolResultCommit: () => {
          db.exec("UPDATE runs SET status = 'cancelled' WHERE id = 'st'");
        },
      });
      expect(out.status).toBe("cancelled");
      const kinds = readRun(db, "st").map((e) => e.kind);
      expect(kinds).not.toContain("tool.result");
      expect(kinds).toContain("unconfirmed_effect");
    } finally {
      db.close();
    }
  });
});

describe("persisted graph state version", () => {
  test("new blobs carry v: 1 (initial and pause)", async () => {
    const base = tmp();
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const manifest = buildDirectGraph({ id: "v", tool: "write_file", args: { path: join(base, "out.txt"), content: "x" } });
      const out = await runGraph(db, "v-run", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        outsideRootPolicy: { allowedRoots: [base] },
      });
      expect(out.status).toBe("paused");
      const refs = readRun(db, "v-run").filter((e) => e.kind === "plan.state");
      expect(refs.length).toBeGreaterThan(0);
      for (const e of refs) {
        const blob = readManifest<PersistedGraphState>(stateDir, (JSON.parse(e.payload) as { planRef: string }).planRef);
        expect(blob.v).toBe(1);
      }
      expect(latestPlanBlob(db, "v-run", stateDir).v).toBe(1);
    } finally {
      db.close();
    }
  });

  test("a blob without v reads as v1; a newer version is refused", () => {
    const old = { runId: "r" } as PersistedGraphState;
    expect(readPersistedState(old).v).toBe(1);
    expect(readPersistedState({ ...old, v: 1 }).v).toBe(1);
    expect(() => readPersistedState({ ...old, v: 2 } as unknown as PersistedGraphState)).toThrow(/newer than this code/);
  });
});
