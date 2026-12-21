import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { checkGovernor } from "../src/graph/engine/governor-check.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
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
  id: "repro-resume-larger",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

test("resuming with a larger softWindow clears stale governorPending below the new soonTokens", async () => {
  const base = mkdtempSync(join(tmpdir(), "rt6-stale-pending-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, "rt6-larger-win");
  try {
    const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
    const persisted: PersistedGraphState = {
      v: 2,
      runId: "rt6-larger-win",
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: { currentNodeId: "loop-1", frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
    };
    const opts: GraphExecutorOptions = {
      mode: "build",
      projectRoot: root,
      stateDir,
      profile: localProfile("http://localhost:1", { instructionFiles: "off", governor: { effectiveWindow: 1_000_000, softWindow: 300_000 } }),
    };
    const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());

    appendEvent(db, "rt6-larger-win", "governor.level", { level: 2, action: "compact_soon", tokens: 50_000 }, { actor: "kernel" });
    const p = createStubProvider([stubTurn({ text: "ok" })]);
    const sent = await sendModelTurn(rc, p, "loop-1", "a".repeat(150_000), AbortSignal.timeout(10_000));
    sent.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "completed", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    const check = checkGovernor(rc);
    expect(check.tokens).toBeLessThan(135_000);
    expect(check.compactLevel).toBe(0);

    await governBeforeTurn(rc, p, "loop-1", "loop-1", []);
    expect(rc.governorPending).toBe(0);
  } finally {
    db.close();
  }
});
