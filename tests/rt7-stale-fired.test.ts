import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { checkGovernor } from "../src/graph/engine/governor-check.ts";
import { sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "a1-stale-fired",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function makeRc(runId: string, softWindow: number) {
  const base = mkdtempSync(join(tmpdir(), "rt7-a1-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, runId);
  const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    v: 2,
    runId,
    manifest,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: { currentNodeId: "loop-1", frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
  };
  const opts: GraphExecutorOptions = {
    mode: "build",
    projectRoot: root,
    stateDir,
    profile: localProfile("http://localhost:1", { instructionFiles: "off", governor: { effectiveWindow: 1_000_000, softWindow } }),
  };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

test("#329: resuming with a larger softWindow after governor.level=3 re-enables level 2 & 3 compaction", async () => {
  const { db, rc } = makeRc("a1-level3", 300_000);
  try {
    appendEvent(db, "a1-level3", "governor.level", { level: 3, action: "compact_now", tokens: 90_000 }, { actor: "kernel" });
    const p1 = createStubProvider([stubTurn({ text: "ok" })]);
    const s1 = await sendModelTurn(rc, p1, "loop-1", "a".repeat(150_000), AbortSignal.timeout(10_000));
    s1.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "completed", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    const c1 = checkGovernor(rc);
    expect(c1.tokens).toBeLessThan(135_000);
    expect(rc.governorPending).toBe(0);

    const p2 = createStubProvider([stubTurn({ text: "ok" })]);
    const s2 = await sendModelTurn(rc, p2, "loop-1", "b".repeat(700_000), AbortSignal.timeout(10_000));
    s2.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "completed", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    const c2 = checkGovernor(rc);
    expect(c2.tokens).toBeGreaterThan(255_000);
    expect(c2.compactLevel).toBe(3);
  } finally {
    db.close();
  }
});

test("#329: resuming with a larger softWindow after governor.level=2 re-enables level 2 compaction", async () => {
  const { db, rc } = makeRc("a1-level2", 300_000);
  try {
    appendEvent(db, "a1-level2", "governor.level", { level: 2, action: "compact_soon", tokens: 50_000 }, { actor: "kernel" });
    const p1 = createStubProvider([stubTurn({ text: "ok" })]);
    const s1 = await sendModelTurn(rc, p1, "loop-1", "a".repeat(150_000), AbortSignal.timeout(10_000));
    s1.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "completed", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    const c1 = checkGovernor(rc);
    expect(c1.tokens).toBeLessThan(135_000);
    expect(rc.governorPending).toBe(0);

    const p2 = createStubProvider([stubTurn({ text: "ok" })]);
    const s2 = await sendModelTurn(rc, p2, "loop-1", "b".repeat(400_000), AbortSignal.timeout(10_000));
    s2.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "completed", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    const c2 = checkGovernor(rc);
    expect(c2.tokens).toBeGreaterThanOrEqual(135_000);
    expect(c2.tokens).toBeLessThan(255_000);
    expect(c2.compactLevel).toBe(2);
  } finally {
    db.close();
  }
});
