import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveGovernor } from "../src/context/governor.ts";
import { estimateItemTokens, estimateTokens } from "../src/context/measure.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, resolveOutputBudget } from "../src/graph/engine/tool-result.ts";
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
  id: "a4-budget",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function makeRc(runId: string, governor: NonNullable<GraphExecutorOptions["profile"]>["governor"], toolsOutputBudget?: number) {
  const base = mkdtempSync(join(tmpdir(), "rt7-a4-"));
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
    ...(toolsOutputBudget !== undefined ? { toolsOutputBudget } : {}),
    profile: { ...ANTHROPIC, governor },
  };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

test("#296: DEFAULT_OUTPUT_BUDGET floor exceeds soonTokens and nowTokens for small valid softWindow (1000)", () => {
  const { db, rc } = makeRc("a4-small", { effectiveWindow: 936_000, softWindow: 1000 }, 400_000);
  try {
    const budgetChars = resolveOutputBudget(rc);
    const gov = resolveGovernor(rc.opts.profile!.governor);
    expect(estimateTokens("x".repeat(budgetChars))).toBeLessThan(gov.soonTokens!);
  } finally {
    db.close();
  }
});

test("#296: control chars within resolveOutputBudget (80k chars) expand in JSON to > soonTokens (90k) without spilling", () => {
  const { db, rc } = makeRc("a4-utf8", { effectiveWindow: 936_000, softWindow: 200_000 }, 400_000);
  try {
    const budgetChars = resolveOutputBudget(rc);
    const gov = resolveGovernor(rc.opts.profile!.governor);
    const items = appendToolResult(rc, "c1", true, "\u0001".repeat(budgetChars));
    expect(estimateItemTokens(items[0]!)).toBeLessThan(gov.soonTokens!);
  } finally {
    db.close();
  }
});

test("#296: programmatic invalid softWindow=NaN makes resolveOutputBudget return unbounded base (400k chars > soonTokens)", () => {
  const { db, rc } = makeRc("a4-nan", { effectiveWindow: 936_000, softWindow: Number.NaN }, 400_000);
  try {
    const budgetChars = resolveOutputBudget(rc);
    // Should still be bounded by effectiveWindow / DEFAULT_SOFT_WINDOW (<= 80k chars), not 400k!
    expect(budgetChars).toBeLessThanOrEqual(80_000);
  } finally {
    db.close();
  }
});
