/**
 * M0 reference scenarios, captured from the pre-M0 code (right after M0.1; m0.md §8 item 1).
 *
 * - GOLDEN: each scenario drives the graph executor through one shape (built-in graphs, pause/resume,
 *   budget pause, breakers, subgraph, rollback). Its normalized event sequence is pinned in
 *   `sequences.json`; the rebuild must reproduce it exactly.
 * - FIXTURES: runs left paused by the pre-M0 code (DB + state dir + project) under
 *   `tests/fixtures/pre-m0/`. The rebuilt executor must resume each to the recorded outcome.
 *   Fixture runs pause before any file write, so they can be resumed from any checkout location;
 *   the one that read a file before pausing acknowledges the relocation drift (see paused-at-budget).
 *
 * Regenerate only from code whose behavior you mean to pin: `bun scripts/capture-golden.ts`.
 */
import type { SqlDb as Database } from "../../src/core/sqlite.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readRun, type LogEvent } from "../../src/core/event-log.ts";
import { rollbackToCheckpoint } from "../../src/core/checkpoints.ts";
import { resumeGraph, runGraph, type GraphRunOutcome, type ResumeGraphOptions } from "../../src/graph/executor.ts";
import {
  buildDirectGraph,
  buildPlanVerifyRepairGraph,
  buildReActGraph,
  type GraphManifestSpec,
  type ModelTurnHandler,
} from "../../src/graph/nodes.ts";

export interface ScenarioCtx {
  db: Database;
  root: string;
  stateDir: string;
}

export type NormEvent = [string, string, string | null];

export function normalize(events: readonly LogEvent[]): NormEvent[] {
  const kindById = new Map(events.map((e) => [e.id, e.kind]));
  return events.map((e) => [e.kind, e.actor, e.parent_id == null ? null : (kindById.get(e.parent_id) ?? "?")]);
}

export interface ScenarioResult {
  statuses: string[];
  runs: Record<string, NormEvent[]>;
}

function base(ctx: ScenarioCtx) {
  return { mode: "build" as const, projectRoot: ctx.root, stateDir: ctx.stateDir };
}

let lastOutcomes: GraphRunOutcome[] = [];
export function takeLastOutcomes(): GraphRunOutcome[] {
  const out = lastOutcomes;
  lastOutcomes = [];
  return out;
}

function collect(ctx: ScenarioCtx, outcomes: GraphRunOutcome[], runIds: string[]): ScenarioResult {
  lastOutcomes = outcomes;
  const runs: Record<string, NormEvent[]> = {};
  for (const id of runIds) runs[id] = normalize(readRun(ctx.db, id));
  return { statuses: outcomes.map((o) => (o.pauseReason ? `${o.status}:${o.pauseReason}` : o.reason ? `${o.status}:${o.reason}` : o.status)), runs };
}

export const HANDLERS: Record<string, () => ModelTurnHandler> = {
  final: () => async () => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 10, tokensOut: 5, estimatedCostUsd: 0.001 }),
  readLoop: () => async () => ({
    proposals: [{ tool: "read_file", args: { path: "hello.txt" } }],
    stopReason: "continue",
    tokensIn: 10,
    tokensOut: 5,
    estimatedCostUsd: 0.001,
  }),
  reactThreeTurn: () => {
    let turns = 0;
    return async () => {
      turns++;
      if (turns === 1) return { proposals: [{ tool: "read_file", args: { path: "hello.txt" } }], stopReason: "continue", tokensIn: 20, tokensOut: 10 };
      if (turns === 2) return { proposals: [{ tool: "write_file", args: { path: "out.txt", content: "processed" } }], stopReason: "continue", tokensIn: 30, tokensOut: 15 };
      return { finalAnswer: "All done", stopReason: "completed", tokensIn: 15, tokensOut: 5 };
    };
  },
  repairJson: () => async () => ({
    proposals: [{ tool: "write_file", args: { path: "config.json", content: '{"ok":true}' } }],
    stopReason: "continue",
    tokensIn: 25,
    tokensOut: 10,
  }),
  oscillate: () => {
    let step = 0;
    return async () => {
      step++;
      return { proposals: [{ tool: "read_file", args: { path: step % 2 === 1 ? "a.txt" : "b.txt" } }], stopReason: "continue" };
    };
  },
  emitAskSubgraph: () => async () => ({
    stopReason: "continue",
    emitSubgraph: {
      id: "sub-ask",
      version: "1.0.0",
      tier: "plan",
      entryNodeId: "child-ask",
      nodes: [
        { id: "child-ask", kind: "ask", question: "write the child file?" },
        { id: "child-write", kind: "act", tool: "write_file", args: { path: "child.txt", content: "child-ok" } },
        { id: "v-child", kind: "verify", verifier: { verifierKind: "file_hash", path: "child.txt" } },
      ],
      edges: [
        { from: "child-ask", to: "child-write" },
        { from: "child-write", to: "v-child" },
      ],
    },
    proposals: [{ tool: "write_file", args: { path: "after-sub.txt", content: "trailing" } }],
  }),
};

export const EXTRA_HANDLERS = {
  writeBodyAndComplete: (): ModelTurnHandler => async () => ({
    proposals: [{ tool: "write_file", args: { path: "body.txt", content: "body" } }],
    stopReason: "completed",
    tokensIn: 5,
    tokensOut: 5,
  }),
  /** In-root write, outside-root write (needs amendment), then another in-root write: the batch pauses mid-way. */
  threeWrites: (outsideFile: string): ModelTurnHandler => async () => ({
    proposals: [
      { tool: "write_file", args: { path: "m1.txt", content: "one" } },
      { tool: "write_file", args: { path: outsideFile, content: "two" } },
      { tool: "write_file", args: { path: "m3.txt", content: "three" } },
    ],
    stopReason: "completed",
    tokensIn: 5,
    tokensOut: 5,
  }),
};

const selfConfigPlan: GraphManifestSpec = {
  id: "approval-plan",
  version: "1.0.0",
  tier: "plan",
  entryNodeId: "r-1",
  planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
  nodes: [
    { id: "r-1", kind: "reason", declaredEffectClass: "self_config" },
    { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "r-1", to: "s-1" }],
};

const askThenWrite: GraphManifestSpec = {
  id: "ask-then-write",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "ask-1",
  nodes: [
    { id: "ask-1", kind: "ask", question: "proceed?" },
    { id: "w-1", kind: "act", tool: "write_file", args: { path: "answered.txt", content: "yes" } },
    { id: "v-1", kind: "verify", verifier: { verifierKind: "file_hash", path: "answered.txt" } },
    { id: "s-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [
    { from: "ask-1", to: "w-1" },
    { from: "w-1", to: "v-1" },
    { from: "v-1", to: "s-1", when: "pass" },
  ],
};

const readLoop = (tier: "direct" | "auto"): GraphManifestSpec => ({
  id: `read-loop-${tier}`,
  version: "1.0.0",
  tier,
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 20, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const subgraphParent: GraphManifestSpec = {
  id: "sub-parent",
  version: "1.0.0",
  tier: "plan",
  entryNodeId: "reason-emit",
  planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write" },
  nodes: [
    {
      id: "reason-emit",
      kind: "reason",
      declaredEffectClass: "file_write",
      maxSurface: { maxNodes: 6, maxEdges: 6, maxDepth: 2, allowedTools: ["write_file"], maxEffectClass: "file_write" },
    },
    { id: "v-parent", kind: "verify", verifier: { verifierKind: "file_hash", path: "after-sub.txt" } },
    { id: "st-parent", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [
    { from: "reason-emit", to: "v-parent" },
    { from: "v-parent", to: "st-parent", when: "pass" },
  ],
};

const checkpointGraph: GraphManifestSpec = {
  id: "ckpt-graph",
  version: "1.0.0",
  entryNodeId: "c1",
  nodes: [
    { id: "c1", kind: "checkpoint", label: "before-edits" },
    { id: "w1", kind: "act", tool: "write_file", args: { path: "base.txt", content: "edit-1" } },
    { id: "w2", kind: "act", tool: "write_file", args: { path: "newSub/created.txt", content: "created" } },
    { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "base.txt" } },
    { id: "v2", kind: "verify", verifier: { verifierKind: "file_hash", path: "newSub/created.txt" } },
    { id: "s1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [
    { from: "c1", to: "w1" },
    { from: "w1", to: "w2" },
    { from: "w2", to: "v1" },
    { from: "v1", to: "v2", when: "pass" },
    { from: "v2", to: "s1", when: "pass" },
  ],
};

const loopBodyAsk: GraphManifestSpec = {
  id: "loop-body-ask",
  version: "1.0.0",
  entryNodeId: "l1",
  nodes: [
    {
      id: "l1",
      kind: "loop",
      declaredEffectClass: "file_write",
      maxIterations: 2,
      terminationCondition: { op: "eq", path: "done", value: true },
      bodyEntryNodeId: "b-ask",
      bodyNodes: [
        { id: "b-ask", kind: "ask", question: "continue body?" },
        { id: "b-reason", kind: "reason", declaredEffectClass: "file_write" },
        { id: "b-verify", kind: "verify", verifier: { verifierKind: "file_hash", path: "body.txt" } },
      ],
      bodyEdges: [
        { from: "b-ask", to: "b-reason" },
        { from: "b-reason", to: "b-verify" },
      ],
    },
    { id: "s-end", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "l1", to: "s-end" }],
};

const multiProposal: GraphManifestSpec = {
  id: "multi-proposal",
  version: "1.0.0",
  entryNodeId: "r1",
  nodes: [
    { id: "r1", kind: "reason", declaredEffectClass: "file_write" },
    { id: "v1", kind: "verify", verifier: { verifierKind: "file_hash", path: "m3.txt" } },
    { id: "s1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [
    { from: "r1", to: "v1" },
    { from: "v1", to: "s1", when: "pass" },
  ],
};

export function seedProject(root: string): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "hello.txt"), "world");
  writeFileSync(join(root, "a.txt"), "aaa");
  writeFileSync(join(root, "b.txt"), "bbb");
  writeFileSync(join(root, "base.txt"), "baseline");
}

export interface GoldenScenario {
  name: string;
  /** Expected statuses of each call: sanity check that the scenario exercises what it claims. */
  expect: string[];
  run(ctx: ScenarioCtx): Promise<ScenarioResult>;
}

export const GOLDEN: GoldenScenario[] = [
  {
    name: "direct-read",
    expect: ["succeeded"],
    async run(ctx) {
      const o = await runGraph(ctx.db, "g-direct-read", buildDirectGraph({ id: "direct-read", tool: "read_file", args: { path: "hello.txt" } }), base(ctx));
      return collect(ctx, [o], ["g-direct-read"]);
    },
  },
  {
    name: "direct-write",
    expect: ["succeeded"],
    async run(ctx) {
      const o = await runGraph(ctx.db, "g-direct-write", buildDirectGraph({ id: "direct-write", tool: "write_file", args: { path: "w.txt", content: "w" } }), base(ctx));
      return collect(ctx, [o], ["g-direct-write"]);
    },
  },
  {
    name: "direct-reason",
    expect: ["succeeded"],
    async run(ctx) {
      const o = await runGraph(ctx.db, "g-direct-reason", buildDirectGraph({ id: "direct-reason", prompt: "hi" }), { ...base(ctx), modelHandler: HANDLERS.final!() });
      return collect(ctx, [o], ["g-direct-reason"]);
    },
  },
  {
    name: "react-three-turn",
    expect: ["succeeded"],
    async run(ctx) {
      const m = buildReActGraph({
        id: "react",
        maxIterations: 5,
        declaredEffectClass: "file_write",
        verify: { verifierKind: "file_hash", path: "out.txt" },
      });
      const o = await runGraph(ctx.db, "g-react", m, { ...base(ctx), approvePlan: true, modelHandler: HANDLERS.reactThreeTurn!() });
      return collect(ctx, [o], ["g-react"]);
    },
  },
  {
    name: "plan-verify-repair",
    expect: ["succeeded"],
    async run(ctx) {
      const m = buildPlanVerifyRepairGraph({
        id: "pvr",
        steps: [{ tool: "write_file", args: { path: "config.json", content: "{bad-json" } }],
        verify: { verifierKind: "schema_check", path: "config.json", requiredKeys: ["ok"] },
      });
      const o = await runGraph(ctx.db, "g-pvr", m, { ...base(ctx), approvePlan: true, modelHandler: HANDLERS.repairJson!() });
      return collect(ctx, [o], ["g-pvr"]);
    },
  },
  {
    name: "approval-pause-resume",
    expect: ["paused:awaiting-plan-approval", "succeeded"],
    async run(ctx) {
      const p = await runGraph(ctx.db, "g-approval", selfConfigPlan, base(ctx));
      const r = await resumeGraph(ctx.db, "g-approval", { ...base(ctx), approvePlan: true, modelHandler: HANDLERS.final!() });
      return collect(ctx, [p, r], ["g-approval"]);
    },
  },
  {
    name: "ask-pause-resume",
    expect: ["paused:awaiting-ask", "succeeded"],
    async run(ctx) {
      const p = await runGraph(ctx.db, "g-ask", askThenWrite, base(ctx));
      const r = await resumeGraph(ctx.db, "g-ask", { ...base(ctx), answer: "yes" });
      return collect(ctx, [p, r], ["g-ask"]);
    },
  },
  {
    name: "budget-pause-grant",
    expect: ["paused:budget_threshold", "succeeded"],
    async run(ctx) {
      const opts = { ...base(ctx), maxSteps: 5, repeatedCallWarn: 99, repeatedCallPause: 99 };
      const p = await runGraph(ctx.db, "g-budget", readLoop("direct"), { ...opts, modelHandler: HANDLERS.readLoop!() });
      const r = await resumeGraph(ctx.db, "g-budget", { ...base(ctx), budgetGrant: { grantSteps: 3 }, modelHandler: HANDLERS.final!() });
      return collect(ctx, [p, r], ["g-budget"]);
    },
  },
  {
    name: "breaker-repeated-call-auto",
    expect: ["failed:repeated_call"],
    async run(ctx) {
      const o = await runGraph(ctx.db, "g-breaker-auto", readLoop("auto"), {
        ...base(ctx),
        repeatedCallWarn: 2,
        repeatedCallPause: 3,
        modelHandler: HANDLERS.oscillate!(),
      });
      return collect(ctx, [o], ["g-breaker-auto"]);
    },
  },
  {
    name: "breaker-repeated-call-interactive",
    expect: ["paused:repeated_call"],
    async run(ctx) {
      const o = await runGraph(ctx.db, "g-breaker-int", readLoop("direct"), {
        ...base(ctx),
        repeatedCallWarn: 2,
        repeatedCallPause: 3,
        modelHandler: HANDLERS.oscillate!(),
      });
      return collect(ctx, [o], ["g-breaker-int"]);
    },
  },
  {
    name: "subgraph-ask-resume",
    expect: ["paused:awaiting-amendment", "paused:awaiting-ask", "succeeded"],
    async run(ctx) {
      const p = await runGraph(ctx.db, "g-sub", subgraphParent, { ...base(ctx), approvePlan: true, modelHandler: HANDLERS.emitAskSubgraph!() });
      const a = await resumeGraph(ctx.db, "g-sub", { ...base(ctx), approveAmendment: true, humanApprovalId: "golden-sub" });
      const r = await resumeGraph(ctx.db, "g-sub", { ...base(ctx), answer: "yes" });
      return collect(ctx, [p, a, r], ["g-sub"]);
    },
  },
  {
    name: "loop-body-ask-resume",
    expect: ["paused:awaiting-ask", "succeeded"],
    async run(ctx) {
      const p = await runGraph(ctx.db, "g-loop-body", loopBodyAsk, { ...base(ctx), modelHandler: EXTRA_HANDLERS.writeBodyAndComplete() });
      const r = await resumeGraph(ctx.db, "g-loop-body", { ...base(ctx), answer: "yes", modelHandler: EXTRA_HANDLERS.writeBodyAndComplete() });
      return collect(ctx, [p, r], ["g-loop-body"]);
    },
  },
  {
    name: "multi-proposal-batch-pause",
    // m1 and the outside write are never verified, so completion integrity pauses before success.
    expect: ["paused:awaiting-amendment", "paused:awaiting-ask", "succeeded"],
    async run(ctx) {
      const ext = join(ctx.root, "..", "ext");
      mkdirSync(ext, { recursive: true });
      const policy = { outsideRootPolicy: { allowedRoots: [ext] } };
      const p = await runGraph(ctx.db, "g-multi", multiProposal, {
        ...base(ctx),
        ...policy,
        modelHandler: EXTRA_HANDLERS.threeWrites(join(ext, "m2.txt")),
      });
      const a = await resumeGraph(ctx.db, "g-multi", { ...base(ctx), ...policy, approveAmendment: true, humanApprovalId: "golden-multi" });
      const r = await resumeGraph(ctx.db, "g-multi", { ...base(ctx), ...policy, humanApprovalId: "golden-multi-unverified" });
      return collect(ctx, [p, a, r], ["g-multi"]);
    },
  },
  {
    name: "checkpoint-rollback",
    expect: ["succeeded"],
    async run(ctx) {
      const o = await runGraph(ctx.db, "g-ckpt", checkpointGraph, base(ctx));
      const ckptId = o.state.lastCheckpointId as number;
      const rb = await rollbackToCheckpoint(ctx.db, "g-ckpt", ckptId, { projectRoot: ctx.root, stateDir: ctx.stateDir });
      if (!rb.ok) throw new Error(`rollback failed: ${rb.reason}`);
      return collect(ctx, [o], ["g-ckpt"]);
    },
  },
  {
    name: "deferred-staging-pause-resume",
    expect: ["paused:awaiting-ask", "succeeded"],
    async run(ctx) {
      const ext = join(ctx.root, "..", "ext");
      mkdirSync(ext, { recursive: true });
      const policy = { outsideRootPolicy: { allowedRoots: [ext] } };
      const m: GraphManifestSpec = {
        id: "deferred",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "act-w",
        planEnvelope: { allowedTools: ["write_file"], maxEffectClass: "file_write", allowOutsideRoot: true },
        nodes: [
          { id: "act-w", kind: "act", tool: "write_file", args: { path: join(ext, "big.txt"), content: "A".repeat(70_000) } },
          { id: "ver-w", kind: "verify", verifier: { verifierKind: "file_hash", targetNodeId: "act-w" } },
          { id: "stop-w", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [
          { from: "act-w", to: "ver-w" },
          { from: "ver-w", to: "stop-w", when: "pass" },
        ],
      };
      const p = await runGraph(ctx.db, "g-deferred", m, { ...base(ctx), ...policy, approvePlan: true });
      const r = await resumeGraph(ctx.db, "g-deferred", { ...base(ctx), ...policy, humanApprovalId: "golden-deferred" });
      return collect(ctx, [p, r], ["g-deferred"]);
    },
  },
];

export interface FixtureScenario {
  name: string;
  runId: string;
  /** Expected pause produced by the pre-M0 code. */
  expectPause: string;
  pause(ctx: ScenarioCtx): Promise<GraphRunOutcome>;
  /** Resume options (JSON-safe) plus a handler key from HANDLERS. */
  resume: { opts: Omit<ResumeGraphOptions, "mode" | "projectRoot" | "stateDir" | "modelHandler">; handler?: string };
}

export const FIXTURES: FixtureScenario[] = [
  {
    name: "paused-at-approval",
    runId: "fx-approval",
    expectPause: "awaiting-plan-approval",
    pause: (ctx) => runGraph(ctx.db, "fx-approval", selfConfigPlan, base(ctx)),
    resume: { opts: { approvePlan: true }, handler: "final" },
  },
  {
    name: "paused-at-ask",
    runId: "fx-ask",
    expectPause: "awaiting-ask",
    pause: (ctx) => runGraph(ctx.db, "fx-ask", askThenWrite, base(ctx)),
    resume: { opts: { answer: "yes" } },
  },
  {
    name: "paused-at-budget",
    runId: "fx-budget",
    expectPause: "budget_threshold",
    pause: (ctx) =>
      runGraph(ctx.db, "fx-budget", readLoop("direct"), {
        ...base(ctx),
        maxSteps: 5,
        repeatedCallWarn: 99,
        repeatedCallPause: 99,
        modelHandler: HANDLERS.readLoop!(),
      }),
    // The loop read hello.txt, so the pause snapshot tracks its absolute path. Relocating the fixture
    // is therefore (correctly) seen as drift; the resume acknowledges it, which also covers ackDrift.
    resume: { opts: { budgetGrant: { grantSteps: 3 }, ackDrift: true }, handler: "final" },
  },
  {
    name: "paused-mid-subgraph",
    runId: "fx-sub",
    expectPause: "awaiting-ask",
    // Two pre-M0 steps: the emitted subgraph first pauses for amendment approval, then at the ask inside it.
    pause: async (ctx) => {
      await runGraph(ctx.db, "fx-sub", subgraphParent, { ...base(ctx), approvePlan: true, modelHandler: HANDLERS.emitAskSubgraph!() });
      return resumeGraph(ctx.db, "fx-sub", { ...base(ctx), approveAmendment: true, humanApprovalId: "fixture-sub" });
    },
    resume: { opts: { answer: "yes" } },
  },
];

export async function resumeFixture(ctx: ScenarioCtx, fx: FixtureScenario): Promise<{ status: string; events: NormEvent[] }> {
  const o = await resumeGraph(ctx.db, fx.runId, {
    ...base(ctx),
    ...fx.resume.opts,
    ...(fx.resume.handler ? { modelHandler: HANDLERS[fx.resume.handler]!() } : {}),
  });
  const status = o.pauseReason ? `${o.status}:${o.pauseReason}` : o.reason ? `${o.status}:${o.reason}` : o.status;
  return { status, events: normalize(readRun(ctx.db, fx.runId)) };
}
