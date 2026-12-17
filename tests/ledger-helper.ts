import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEDGER_HEADING } from "../src/context/ledger/ledger.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

export const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
export const isSummaryRequest = (r: CompiledRequest) => JSON.stringify(r.body.messages).includes("Stop working on the task");
export const ledgerCopies = (r: CompiledRequest) =>
  (r.body.messages as { content?: unknown }[]).filter((m) => typeof m.content === "string" && m.content.includes(LEDGER_HEADING));

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "ledger-request",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt: "start task", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

export function ledgerRun(runId: string, extra: Partial<GraphExecutorOptions> = {}) {
  const base = mkdtempSync(join(tmpdir(), "ledger-request-"));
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
  const profile = { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const, governor: { effectiveWindow: 100_000 } };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, profile, ...extra };
  const rc = (more: Partial<GraphExecutorOptions> = {}) => new RunContext(db, desugared, persisted, { ...opts, ...more }, {}, new Set(), Date.now());
  return { db, rc, root };
}

export async function turn(rc: RunContext, prompt: string | undefined, inputTokens = 100): Promise<CompiledRequest> {
  const p = createStubProvider([stubTurn({ text: "ok", usage: { inputTokens, outputTokens: 10 } })], { passBack: "none" });
  const sent = await sendModelTurn(rc, p, "loop-1", prompt, AbortSignal.timeout(10_000));
  sent.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
  return p.requests[0]!;
}

