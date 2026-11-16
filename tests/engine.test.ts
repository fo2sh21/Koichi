import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { readPersistedState } from "../src/graph/engine/resume.ts";
import { runGraph, type PersistedGraphState } from "../src/graph/executor.ts";
import { buildDirectGraph, hydrateGraphNode, type GraphNodeSpec, type LoopNode, type LoopStepInput } from "../src/graph/nodes.ts";
import type { SealedNodeRuntime } from "../src/graph/runtime.ts";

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
