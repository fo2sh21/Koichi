import { defaultRegistry } from "../src/tools/registry.ts";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { renderTaskContract } from "../src/context/prefix-sections.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { resumeGraph, runGraph, type PersistedGraphState } from "../src/graph/executor.ts";
import {
  buildReActGraph,
  hydrateGraphNode,
  type GraphManifestSpec,
  type GraphNodeSpec,
  type LoopNode,
  type LoopStepInput,
} from "../src/graph/nodes.ts";
import type { SealedNodeRuntime } from "../src/graph/runtime.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { readFileTool } from "../src/tools/read_file.ts";
import { createRegistry } from "../src/tools/registry.ts";

function fakeRt(state: Record<string, unknown>, turn: Record<string, unknown> = {}): SealedNodeRuntime {
  return {
    readState: () => state,
    setState: (k: string, v: unknown) => {
      state[k] = v;
    },
    proposeModelTurn: async () => turn,
  } as unknown as SealedNodeRuntime;
}

describe("unbounded loop nodes", () => {
  test("desugar accepts unbounded loops and large caps.maxLoopIterations while enforcing node cap", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lma-desugar-loop-"));
    try {
      const unbounded = desugarManifest(
        {
          id: "unbounded",
          version: "1.0.0",
          entryNodeId: "lp",
          nodes: [
            { id: "lp", kind: "loop", declaredEffectClass: "read" },
            { id: "st", kind: "stop", stopDisposition: "succeeded" },
          ],
          edges: [{ from: "lp", to: "st" }],
        },
        { registry: defaultRegistry(), projectRoot: tmp },
      );
      expect(unbounded.caps.maxLoopIterations).toBeUndefined();
      expect(unbounded.maxRetryProduct).toBe(1);
      expect(unbounded.totalRetryBudget).toBe(0);

      const largeCap = desugarManifest(
        {
          id: "large-cap",
          version: "1.0.0",
          entryNodeId: "lp",
          caps: { maxLoopIterations: 500 },
          nodes: [
            { id: "lp", kind: "loop", declaredEffectClass: "read", maxIterations: 3 },
            { id: "st", kind: "stop", stopDisposition: "succeeded" },
          ],
          edges: [{ from: "lp", to: "st" }],
        },
        { registry: defaultRegistry(), projectRoot: tmp },
      );
      expect(largeCap.caps.maxLoopIterations).toBe(500);

      expect(() =>
        desugarManifest(
          {
            id: "node-over-cap",
            version: "1.0.0",
            entryNodeId: "lp",
            caps: { maxLoopIterations: 5 },
            nodes: [
              { id: "lp", kind: "loop", declaredEffectClass: "read", maxIterations: 6 },
              { id: "st", kind: "stop", stopDisposition: "succeeded" },
            ],
            edges: [{ from: "lp", to: "st" }],
          },
          { registry: defaultRegistry(), projectRoot: tmp },
        ),
      ).toThrow(/exceeds cap/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("an unbounded loop around a retrying child does not trip maxTotalRetry or maxRetryProduct", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lma-loop-retry-"));
    try {
      const g = desugarManifest(
        {
          id: "unbounded-retry-body",
          version: "1.0.0",
          entryNodeId: "lp",
          caps: { maxTotalRetry: 2, maxRetryProduct: 3 },
          nodes: [
            {
              id: "lp",
              kind: "loop",
              declaredEffectClass: "read",
              bodyEntryNodeId: "ret",
              bodyNodes: [
                { id: "ret", kind: "retrieve", tool: "read_file", args: { path: "a.txt" } },
                { id: "ver", kind: "verify", verifier: { verifierKind: "noop_read_only" } },
                { id: "rep", kind: "repair", declaredEffectClass: "read" },
              ],
              bodyEdges: [
                { from: "ret", to: "ver" },
                { from: "ver", to: "rep", when: "fail", isRepairEdge: true, maxRepairRounds: 2 },
                { from: "rep", to: "ver" },
              ],
            },
            { id: "st", kind: "stop", stopDisposition: "succeeded" },
          ],
          edges: [{ from: "lp", to: "st" }],
        },
        { registry: defaultRegistry(), projectRoot: tmp },
      );
      expect(g.maxRetryProduct).toBe(3);
      expect(g.totalRetryBudget).toBe(2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("LoopNode.step with no bound at iteration 10,000 never exits or exhausts on count", async () => {
    const term = { op: "eq" as const, path: "done", value: true };
    const loop = (spec: Partial<GraphNodeSpec> = {}) =>
      hydrateGraphNode({ id: "L", kind: "loop", terminationCondition: term, ...spec } as GraphNodeSpec) as LoopNode;
    const stepAt10k = (over: Partial<LoopStepInput>): LoopStepInput => ({
      phase: "begin",
      iteration: 10_000,
      hasBody: false,
      ...over,
    });

    expect(await loop().step(stepAt10k({ hasBody: false }), fakeRt({}))).toEqual({ kind: "inlineTurn" });
    expect(await loop().step(stepAt10k({ hasBody: true }), fakeRt({}))).toEqual({ kind: "enterBody" });
    expect(await loop().step(stepAt10k({}), fakeRt({ done: true }))).toEqual({ kind: "loopExit" });

    expect(await loop().step(stepAt10k({ phase: "turn" }), fakeRt({}, { stopReason: "continue" }))).toEqual({
      kind: "loopIterate",
      willTerminate: false,
    });
    const st: Record<string, unknown> = {};
    expect(await loop().step(stepAt10k({ phase: "turn" }), fakeRt(st, { stopReason: "completed" }))).toEqual({
      kind: "loopExit",
    });
    expect(st.done).toBe(true);
    expect(await loop().step(stepAt10k({ phase: "turn" }), fakeRt({}, { earlyOutcome: "paused" }))).toEqual({
      kind: "outcome",
      outcome: "paused",
    });

    expect(await loop({ terminationCondition: undefined }).step(stepAt10k({ phase: "finish" }), fakeRt({}))).toEqual({
      kind: "next",
      edge: "always",
    });
    expect(await loop().step(stepAt10k({ phase: "finish" }), fakeRt({}))).toEqual({
      kind: "next",
      edge: "always",
    });
  });

  test("task contract omits the loop iterations line when maxLoopIterations is undefined", () => {
    const withoutBound = renderTaskContract({
      tier: "plan",
      allowedTools: ["read_file"],
      maxEffectClass: "read",
      allowOutsideRoot: false,
      maxToolsPerTurn: 16,
    });
    expect(withoutBound).not.toContain("Loop iterations at most");
    expect(withoutBound).toBe(
      "## Task contract\nTier: plan\nAllowed tools: read_file\nHighest effect class: read\nPaths outside the project root: reads: call the tool directly, the harness asks the user (no ask_user first); writes: refused\nTool calls per turn at most: 16\nBudget: none set",
    );

    const withBound = renderTaskContract({
      tier: "plan",
      allowedTools: ["read_file"],
      maxEffectClass: "read",
      allowOutsideRoot: false,
      maxLoopIterations: 12,
      maxToolsPerTurn: 16,
    });
    expect(withBound).toContain("Loop iterations at most: 12");
  });

  test("unbounded loop runs 151 turns without maxSteps or loop exhaustion", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lma-loop-151-"));
    const ws = join(tmp, "ws");
    const stateDir = join(tmp, "state");
    mkdirSync(ws, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    for (let i = 0; i < 150; i++) writeFileSync(join(ws, `f${i}.txt`), "x");

    const db = openLog(":memory:");
    try {
      const registry = createRegistry([
        {
          ...readFileTool,
          run: (args) => ({ path: (args as { path: string }).path, content: "x", truncated: false }),
        },
      ]);
      const manifest: GraphManifestSpec = {
        id: "unbounded-react",
        version: "1.0.0",
        tier: "plan",
        profile: "coding",
        entryNodeId: "loop-1",
        nodes: [
          {
            id: "loop-1",
            kind: "loop",
            declaredEffectClass: "read",
            terminationCondition: { op: "eq", path: "done", value: true },
          },
          { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "loop-1", to: "stop-1" }],
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      };

      let turn = 0;
      const provider = createStubProvider(() => {
        turn++;
        if (turn === 151) return stubTurn({ text: "done", usage: { inputTokens: 1, outputTokens: 1 } });
        return stubTurn({
          calls: [{ name: "read_file", args: { path: `f${turn - 1}.txt` } }],
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      });

      const out = await runGraph(db, "unbounded-151", manifest, {
        mode: "build",
        projectRoot: ws,
        stateDir,
        approvePlan: true,
        registry,
        provider,
      });

      expect(out.status).toBe("succeeded");
      expect(provider.requests.length).toBe(151);
      const sys = (provider.requests[0]!.body.messages as { role: string; content: string }[])[0]!.content;
      expect(sys).not.toContain("Loop iterations at most");

      const kinds = readRun(db, "unbounded-151").map((e) => e.kind);
      expect(kinds).not.toContain("budget.watch");
      expect(kinds).not.toContain("budget.exceeded");
      expect(kinds.some((k) => k.includes("exhaust"))).toBe(false);
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test("pausing an unbounded loop omits maxIterations from the saved frame instead of writing null", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "lma-loop-pause-"));
    const ws = join(tmp, "ws");
    const stateDir = join(tmp, "state");
    mkdirSync(ws, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(ws, "a.txt"), "alpha");

    const db = openLog(":memory:");
    try {
      const manifest: GraphManifestSpec = {
        id: "unbounded-pause",
        version: "1.0.0",
        tier: "plan",
        entryNodeId: "loop-1",
        nodes: [
          {
            id: "loop-1",
            kind: "loop",
            declaredEffectClass: "read",
            terminationCondition: { op: "eq", path: "done", value: true },
          },
          { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "loop-1", to: "stop-1" }],
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
      };

      const paused = await runGraph(db, "unb-pause", manifest, {
        mode: "build",
        projectRoot: ws,
        stateDir,
        approvePlan: true,
        maxSteps: 1,
        provider: createStubProvider([
          stubTurn({ calls: [{ name: "read_file", args: { path: "a.txt" } }] }),
        ]),
      });
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("budget_threshold");

      const ev = readRun(db, "unb-pause").filter((e) => e.kind === "plan.state").at(-1)!;
      const blob = readManifest<PersistedGraphState>(stateDir, (JSON.parse(ev.payload) as { planRef: string }).planRef);
      expect(blob.cursor.frames.length).toBe(1);
      expect("maxIterations" in blob.cursor.frames[0]!).toBe(false);

      const resumed = await resumeGraph(db, "unb-pause", {
        mode: "build",
        projectRoot: ws,
        stateDir,
        budgetGrant: { grantSteps: 5 },
        provider: createStubProvider([stubTurn({ text: "done" })]),
      });
      expect(resumed.status).toBe("succeeded");
    } finally {
      db.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("buildReActGraph with no maxIterations yields a loop node without maxIterations and desugars as unbounded", () => {
    const tmp = mkdtempSync(join(tmpdir(), "lma-react-unbounded-"));
    try {
      const m = buildReActGraph({ id: "x" });
      const loopNode = m.nodes.find((n) => n.kind === "loop")!;
      expect("maxIterations" in loopNode).toBe(false);
      expect(loopNode.maxIterations).toBeUndefined();
      const g = desugarManifest(m, { registry: defaultRegistry(), projectRoot: tmp });
      expect(g.caps.maxLoopIterations).toBeUndefined();
      expect(g.maxRetryProduct).toBe(1);
      expect(g.totalRetryBudget).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
