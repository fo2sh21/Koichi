import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { levelAfterCompaction, resolveGovernor } from "../src/context/governor.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { checkGovernor } from "../src/graph/engine/governor-check.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const isSummaryRequest = (r: CompiledRequest) => JSON.stringify(r.body.messages).includes("Stop working on the task");

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "window-tight",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt: "start task", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function setup(runId: string, effectiveWindow: number, extra: Partial<GraphExecutorOptions> = {}) {
  const base = mkdtempSync(join(tmpdir(), "window-tight-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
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
  const profile = { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const, governor: { effectiveWindow } };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, profile, ...extra };
  const rc = (more: Partial<GraphExecutorOptions> = {}) => new RunContext(db, desugared, persisted, { ...opts, ...more }, {}, new Set(), Date.now());
  return { db, rc };
}

async function compactOnce(runId: string, effectiveWindow: number, extra: Partial<GraphExecutorOptions> = {}) {
  const { db, rc } = setup(runId, effectiveWindow, extra);
  const p1 = createStubProvider(
    [stubTurn({ calls: [{ id: "c1", name: "read_file", args: { path: "a.txt" } }], usage: { inputTokens: effectiveWindow, outputTokens: 100 } }), stubTurn({ text: "done" })],
    { passBack: "none" },
  );
  const rc1 = rc();
  const sent = await sendModelTurn(rc1, p1, "loop-1", "start task", AbortSignal.timeout(10_000));
  sent.record({ nodeId: "loop-1", proposalCount: 1, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
  noteAppended(rc1, appendToolResult(rc1, "c1", true, "x".repeat(6_000)));
  const rc2 = rc();
  const p2 = createStubProvider((req) => stubTurn({ text: isSummaryRequest(req) ? SUMMARY : "done" }), { passBack: "none" });
  const outcome = await governBeforeTurn(rc2, p2, "loop-1", "loop-1", []);
  const compacted = readRun(db, runId).filter((e) => e.kind === "governor.compacted");
  const tokens = compacted.length > 0 ? (JSON.parse(compacted[0]!.payload) as { tokens: number }).tokens : -1;
  return { db, rc, rc2, outcome, tokens };
}

describe("compaction that leaves the window tight", () => {
  test("holds level 2 when context ends at 80% of soonTokens or more", () => {
    const cfg = resolveGovernor({ effectiveWindow: 10_000 });
    expect(levelAfterCompaction(cfg, 3_000)).toBe(0);
    expect(levelAfterCompaction(cfg, 3_600)).toBe(2);
    expect(levelAfterCompaction(cfg, 4_600)).toBe(2);
    expect(levelAfterCompaction(cfg, 9_000)).toBe(3);
    expect(levelAfterCompaction(resolveGovernor({}), 150_000)).toBe(0);
  });

  test("warns once, holds the level, and the hold survives a resume", async () => {
    const probe = await compactOnce("r-probe", 100_000, { forceCompaction: true });
    expect(probe.tokens).toBeGreaterThan(0);
    const window = Math.floor(probe.tokens / 0.4);
    const { db, rc, rc2, outcome } = await compactOnce("r-tight", window);
    expect(outcome).toBeNull();
    const events = readRun(db, "r-tight");
    expect(events.filter((e) => e.kind === "governor.compacted").length).toBe(1);
    expect(events.filter((e) => e.kind === "governor.window_tight").length).toBe(1);
    expect(rc2.governorFired).toBe(2);
    const resumed = rc();
    expect(checkGovernor(resumed).compactLevel).toBe(0);
    expect(resumed.governorFired).toBe(2);
    const again = rc({ forceCompaction: true });
    noteAppended(again, appendToolResult(again, "c1", true, "y".repeat(6_000)));
    const p = createStubProvider((req) => stubTurn({ text: isSummaryRequest(req) ? SUMMARY : "done" }), { passBack: "none" });
    await governBeforeTurn(again, p, "loop-1", "loop-1", []);
    const after = readRun(db, "r-tight");
    expect(after.filter((e) => e.kind === "governor.compacted").length).toBe(2);
    expect(after.filter((e) => e.kind === "governor.window_tight").length).toBe(1);
  });

  test("a compaction with room left neither warns nor holds", async () => {
    const { db, rc2, tokens } = await compactOnce("r-roomy", 30_000);
    expect(tokens).toBeLessThan(Math.floor(30_000 * 0.45 * 0.8));
    expect(readRun(db, "r-roomy").some((e) => e.kind === "governor.window_tight")).toBe(false);
    expect(rc2.governorFired).toBe(0);
  });
});
