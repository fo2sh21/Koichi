import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { codeGraphExecOpts, codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { contextFoldTool } from "../src/tools/context.ts";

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

function makeEnv(runId: string, profile?: GraphExecutorOptions["profile"]) {
  const base = mkdtempSync(join(tmpdir(), "rt6-usage-mark-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
  const db = openLog(":memory:");
  dbs.push(db);
  startRun(db, runId);
  const cg = effectiveCodeGraph(undefined, undefined);
  const reg = codeGraphRegistry(cg);
  const spec: GraphManifestSpec = {
    id: "rt6-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 20, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
  const desugared = desugarManifest(spec, { registry: reg, projectRoot: root });
  const persisted: PersistedGraphState = {
    runId,
    manifest: spec,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
  };
  const execOpts: GraphExecutorOptions = {
    mode: "build",
    projectRoot: root,
    stateDir,
    ...codeGraphExecOpts(cg),
    ...(profile ? { profile } : {}),
  };
  return { root, stateDir, db, rc: new RunContext(db, desugared, persisted, execOpts, {}, new Set(), Date.now()) };
}

test("a failed summary after stash/mask rewrites clears the stale usage mark", async () => {
  const { db, rc, root, stateDir } = makeEnv("rt6-f4-fail", localProfile("http://localhost", { sessionHeader: "x-s" }));
  const provider = createStubProvider((req, turn) => {
    const last = JSON.stringify((req.body.messages as unknown[]).at(-1));
    if (last.includes("Write a summary of the conversation")) return stubTurn({ text: "not a summary" });
    return stubTurn({ text: `w ${turn}`, calls: [{ id: `f${turn}`, name: "read_file", args: { path: "src/a.ts" } }], usage: { inputTokens: 80000, outputTokens: 500 } });
  });
  for (let t = 0; t < 6; t++) {
    const sent = await sendModelTurn(rc, provider, "loop-1", t === 0 ? "go" : undefined, AbortSignal.timeout(30_000));
    sent.record({ nodeId: "loop-1", proposalCount: 1, stopReason: sent.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, sent.turn.proposals[0]!.toolCallId!, true, "w".repeat(3000)));
  }
  const cfPid = appendEvent(db, "rt6-f4-fail", "tool.proposed", { nodeId: "loop-1", tool: "context_fold", args: { seqFrom: 1, seqTo: 8, label: "drop" } }, { actor: "model" }).id;
  const cfOut = contextFoldTool.run({ seqFrom: 1, seqTo: 8, label: "drop" }, { projectRoot: root, runId: "rt6-f4-fail", log: db, stateDir });
  appendEvent(db, "rt6-f4-fail", "tool.result", { nodeId: "loop-1", tool: "context_fold", proposalId: cfPid, ok: true, output: cfOut }, { actor: "kernel" });
  const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 4000, soonTokens: 2000, nowTokens: 6000 }, AbortSignal.timeout(30_000));
  expect(out.ok).toBe(false);
  expect(rc.usageMark).toBeNull();
});
