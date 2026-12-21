import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { contextFoldTool, contextListTool } from "../src/tools/context.ts";

const dirs: string[] = [];
const dbs: ReturnType<typeof openLog>[] = [];
afterAll(() => {
  for (const db of dbs) {
    try { db.close(); } catch {}
  }
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function validBody(): string {
  return ["## Goal", "g", "## Done", "d", "## Decisions", "c", "## Files touched", "f", "## Failed attempts", "n", "## Open problems", "o", "## Next", "x"].join("\n");
}

function makeEnv(runId: string) {
  const base = mkdtempSync(join(tmpdir(), "lma-rt6-df3-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  const db = openLog(":memory:");
  dbs.push(db);
  startRun(db, runId);
  const manifest: GraphManifestSpec = {
    id: "repro-df3",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
  const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    runId,
    manifest,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
  };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir };
  return { db, root, stateDir, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

test("append-only provider refuses context_fold and hides pending stashes", async () => {
  const runId = "f3-ao";
  const { db, root, stateDir, rc } = makeEnv(runId);
  const script = (_req: unknown, turn: number) =>
    turn < 4
      ? stubTurn({ calls: [{ id: `c${turn}`, name: "read_file", args: { path: "src/a.ts" } }], usage: { inputTokens: 100, outputTokens: 50 } })
      : stubTurn({ text: validBody(), usage: { inputTokens: 900, outputTokens: 120 } });
  const provider = createStubProvider(script, { wire: "anthropic", passBack: "omit-as-run" });

  for (let t = 0; t < 4; t++) {
    const sent = await sendModelTurn(rc, provider, "loop-1", t === 0 ? "go" : undefined, AbortSignal.timeout(30_000));
    sent.record({ nodeId: "loop-1", proposalCount: 1, stopReason: sent.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, sent.turn.proposals[0]!.toolCallId!, true, "y".repeat(2500)));
  }

  const pid = appendEvent(db, runId, "tool.proposed", { nodeId: "loop-1", tool: "context_fold", args: { seqFrom: 1, seqTo: 8, label: "fold me" } }, { actor: "model" }).id;
  const ctx = { projectRoot: root, runId, log: db, stateDir };
  const cf = contextFoldTool.run({ seqFrom: 1, seqTo: 8, label: "fold me" }, ctx) as { queued: boolean; error?: string };
  expect(cf.queued).toBe(false);
  expect(cf.error).toContain("this provider folds by summarizing");
  appendEvent(db, runId, "tool.result", { nodeId: "loop-1", tool: "context_fold", proposalId: pid, ok: true, output: cf }, { actor: "kernel" });

  const comp = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 4000, soonTokens: 2000, nowTokens: 6000 }, AbortSignal.timeout(30_000));
  expect(comp.ok).toBe(true);
  const listed = contextListTool.run({}, ctx) as { stashed?: string[] };
  expect((listed.stashed ?? []).some((s) => s.includes("pending"))).toBe(false);
});
