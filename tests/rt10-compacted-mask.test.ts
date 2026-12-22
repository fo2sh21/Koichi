import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn, type StubProvider } from "../src/providers/stub.ts";
import type { CompiledRequest, StreamEvent } from "../src/providers/types.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
const dbs: ReturnType<typeof openLog>[] = [];
afterAll(() => {
  for (const db of dbs) {
    try {
      db.close();
    } catch {}
  }
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const validBody = [
  "## Goal", "g", "## Done", "d", "## Decisions", "c", "## Files touched", "f",
  "## Failed attempts", "n", "## Open problems", "o", "## Next", "x",
].join("\n");

function loop(): GraphManifestSpec {
  return {
    id: "compact-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function setup(runId: string, profile?: GraphExecutorOptions["profile"]): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "rt10-compact-mask-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  dbs.push(db);
  startRun(db, runId);
  const spec = loop();
  const desugared = desugarManifest(spec, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    runId,
    manifest: spec,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
  };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, ...(profile ? { profile } : {}) };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

async function driveTurns(rc: RunContext, provider: StubProvider, size: number): Promise<void> {
  for (let t = 0; t < 6; t++) {
    const prompt = t === 0 ? "do the thing" : undefined;
    const sent = await sendModelTurn(rc, provider, "loop-1", prompt, AbortSignal.timeout(30000));
    sent.record({ nodeId: "loop-1", proposalCount: sent.turn.proposals.length, stopReason: sent.turn.stopReason, usageEstimated: false, estimatedCostUsd: sent.turn.estimatedCostUsd ?? 0 }, { actor: "model" });
    const items = [];
    for (const p of sent.turn.proposals) {
      if (p.toolCallId) items.push(...appendToolResult(rc, p.toolCallId, true, "x".repeat(size)));
    }
    noteAppended(rc, items);
  }
}

function scripted(finish: string): (req: CompiledRequest, turn: number) => ReturnType<typeof stubTurn> {
  return (_req, turn) => {
    if (turn < 6) {
      const id = `c${turn + 1}`;
      return stubTurn({ text: `working ${id}`, calls: [{ id, name: "read_file", args: { path: `f${turn + 1}.txt` } }], usage: { inputTokens: 100, outputTokens: 50 } });
    }
    return stubTurn({ text: finish, usage: { inputTokens: 200, outputTokens: 30 } });
  };
}

function eventsOf(db: ReturnType<typeof openLog>, runId: string, kind: string): Record<string, unknown>[] {
  return readRun(db, runId).filter((e) => e.kind === kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

test("mask rewrite committed before summarize fails logs governor.compacted without rotating session", async () => {
  const profile = localProfile("http://localhost", { sessionHeader: "x-test-session" });
  const { db, rc } = setup("mask-then-fail", profile);
  const provider = createStubProvider(scripted("not a valid summary") as (req: CompiledRequest, turn: number) => StreamEvent[]);
  await driveTurns(rc, provider, 3000);
  const oldSession = rc.sessionId;
  const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 1000 }, AbortSignal.timeout(30000));
  expect(out.ok).toBe(false);
  const compacted = eventsOf(db, "mask-then-fail", "governor.compacted");
  expect(compacted).toHaveLength(1);
  const steps = compacted[0]!.steps as { strategy: string }[];
  expect(steps.map((s) => s.strategy)).toContain("mask");
  expect(steps.some((s) => s.strategy === "summarize")).toBe(false);
  expect(compacted[0]).not.toHaveProperty("sessionId");
  expect(rc.sessionId).toBe(oldSession);
  expect(eventsOf(db, "mask-then-fail", "governor.compaction_failed")).toHaveLength(1);
  const rewrites = readRun(db, "mask-then-fail").filter((e) => e.kind === "transcript.rewrite").map((e) => (JSON.parse(e.payload) as { kind: string }).kind);
  expect(rewrites).toContain("mask");
  expect(rewrites).not.toContain("compaction");
});

test("successful summarize still rotates session and logs sessionId", async () => {
  const profile = localProfile("http://localhost", { sessionHeader: "x-test-session" });
  const { db, rc } = setup("summarize-ok", profile);
  const provider = createStubProvider(scripted(validBody) as (req: CompiledRequest, turn: number) => StreamEvent[]);
  await driveTurns(rc, provider, 3000);
  const oldSession = rc.sessionId;
  const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 1000 }, AbortSignal.timeout(30000));
  expect(out.ok).toBe(true);
  const compacted = eventsOf(db, "summarize-ok", "governor.compacted");
  expect(compacted).toHaveLength(1);
  expect(compacted[0]!.sessionId).toBe(rc.sessionId as string);
  expect(rc.sessionId).not.toBe(oldSession);
});

test("no committed steps logs no governor.compacted", async () => {
  const { db, rc } = setup("no-steps");
  const provider = createStubProvider(scripted(validBody) as (req: CompiledRequest, turn: number) => StreamEvent[]);
  for (let t = 0; t < 2; t++) {
    const sent = await sendModelTurn(rc, provider, "loop-1", t === 0 ? "hi" : undefined, AbortSignal.timeout(30000));
    sent.record({ nodeId: "loop-1", proposalCount: sent.turn.proposals.length, stopReason: sent.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
  }
  const before = eventsOf(db, "no-steps", "transcript.rewrite").length;
  const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 1_000_000 }, AbortSignal.timeout(30000));
  expect(out.ok).toBe(true);
  if (!out.ok) throw new Error("unreachable");
  expect(out.result.steps).toHaveLength(0);
  expect(eventsOf(db, "no-steps", "transcript.rewrite")).toHaveLength(before);
  expect(eventsOf(db, "no-steps", "governor.compacted")).toHaveLength(0);
});
