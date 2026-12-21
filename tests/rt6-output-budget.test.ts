import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGovernor } from "../src/context/governor.ts";
import { estimateTokens } from "../src/context/measure.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { resolveOutputBudget } from "../src/graph/engine/tool-result.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC } from "../src/providers/profiles.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "repro-budget",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

test("a configured tool output budget stays below soonTokens under a soft window", () => {
  const base = mkdtempSync(join(tmpdir(), "rt6-budget-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, "repro-budget");
  try {
    const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
    const persisted: PersistedGraphState = {
      v: 2,
      runId: "repro-budget",
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: { currentNodeId: "loop-1", frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
    };
    const opts: GraphExecutorOptions = {
      mode: "build",
      projectRoot: root,
      stateDir,
      toolsOutputBudget: 400_000,
      profile: { ...ANTHROPIC, governor: { effectiveWindow: 936_000, softWindow: 200_000 } },
    };
    const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
    const budgetChars = resolveOutputBudget(rc);
    const budgetTokens = estimateTokens("x".repeat(budgetChars));
    const gov = resolveGovernor(rc.opts.profile!.governor);
    expect(budgetTokens).toBeLessThan(gov.soonTokens!);
  } finally {
    db.close();
  }
});
