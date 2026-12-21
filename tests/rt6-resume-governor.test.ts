import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { checkGovernor } from "../src/graph/engine/governor-check.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const isSummaryRequest = (r: CompiledRequest) => JSON.stringify(r.body.messages).includes("Stop working on the task");

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "repro-resume-smaller",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function setup(runId: string, effectiveWindow: number, softWindow: number) {
  const base = mkdtempSync(join(tmpdir(), "rt6-resume-gov-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, runId);
  setRunStatus(db, runId, "approved", "user");
  setRunStatus(db, runId, "running", "user");
  const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    v: 2,
    runId,
    manifest,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: { currentNodeId: "loop-1", frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
  };
  const makeRc = (sw: number) => {
    const opts: GraphExecutorOptions = {
      mode: "build",
      projectRoot: root,
      stateDir,
      profile: localProfile("http://localhost:1", { instructionFiles: "off", governor: { effectiveWindow, softWindow: sw } }),
    };
    return new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
  };
  return { db, makeRc };
}

test("resuming with a smaller softWindow after governor.compacted still triggers level 3 compaction", async () => {
  const { db, makeRc } = setup("rt6-smaller-win", 1_000_000, 200_000);
  try {
    appendEvent(db, "rt6-smaller-win", "governor.compacted", { nodeId: "loop-1", level: 2, steps: [], tokens: 120_000, underTarget: false }, { actor: "kernel" });
    const resumed = makeRc(100_000);
    const p = createStubProvider([stubTurn({ text: "working", calls: [{ id: "c1", name: "read_file", args: { path: "f" } }] })]);
    const sent = await sendModelTurn(resumed, p, "loop-1", "x".repeat(400_000), AbortSignal.timeout(10_000));
    sent.record({ nodeId: "loop-1", proposalCount: 1, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(resumed, appendToolResult(resumed, "c1", true, "y".repeat(200_000)));

    const check = checkGovernor(resumed);
    expect(check.tokens).toBeGreaterThan(85_000);
    expect(check.compactLevel).toBe(3);
  } finally {
    db.close();
  }
});

test("resuming after a compaction that hit context_overflow still stops on overflow", async () => {
  const { db, makeRc } = setup("rt6-overflow-resume", 1_000_000, 10_000);
  try {
    const rc1 = makeRc(10_000);
    const p1 = createStubProvider([stubTurn({ text: "working", calls: [{ id: "c1", name: "read_file", args: { path: "f" } }] })]);
    const sent = await sendModelTurn(rc1, p1, "loop-1", "h".repeat(30_000), AbortSignal.timeout(10_000));
    sent.record({ nodeId: "loop-1", proposalCount: 1, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc1, appendToolResult(rc1, "c1", true, "t".repeat(10_000)));

    const p2 = createStubProvider((req) => stubTurn({ text: isSummaryRequest(req) ? SUMMARY : "done" }), { passBack: "none" });
    const paused = await governBeforeTurn(rc1, p2, "loop-1", "loop-1", []);
    expect(paused?.status).toBe("paused");
    expect(paused && "pauseReason" in paused ? paused.pauseReason : undefined).toBe("context_overflow");

    setRunStatus(db, "rt6-overflow-resume", "running", "user");
    const resumed = makeRc(10_000);
    const outcome = await governBeforeTurn(resumed, p2, "loop-1", "loop-1", []);
    expect(outcome).not.toBeNull();
  } finally {
    db.close();
  }
});
