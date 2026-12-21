import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compact } from "../src/context/compaction.ts";
import { liveRows } from "../src/context/mask.ts";
import { applyStashes } from "../src/context/recall/stash.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript, collectToolCallIds } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider } from "../src/providers/stub.ts";
import { codeGraphExecOpts, codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { contextExpandTool, contextFoldTool, contextListTool } from "../src/tools/context.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function callTool(
  db: ReturnType<typeof openLog>,
  runId: string,
  id: string,
  tool: string,
  args: Record<string, unknown>,
  output: unknown,
): number {
  appendTranscript(db, runId, [
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: true, name: tool, args }] } },
  ]);
  const prop = appendEvent(db, runId, "tool.proposed", { tool, args }, { actor: "model" });
  const seq = appendEvent(db, runId, "tool.result", { tool, proposalId: prop.id, ok: true, output }, { actor: "kernel" }).seq;
  appendTranscript(db, runId, [
    { source: "tool", item: { kind: "tool_result", toolCallId: id, ok: true, content: JSON.stringify(output) } },
  ]);
  return seq;
}

function makeRunContext(db: ReturnType<typeof openLog>, runId: string) {
  const base = mkdtempSync(join(tmpdir(), "rt6-cf1-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  const cg = effectiveCodeGraph(undefined, undefined);
  const reg = codeGraphRegistry(cg);
  const spec: GraphManifestSpec = {
    id: "rt6-cf1-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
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
  return new RunContext(
    db,
    desugared,
    persisted,
    { mode: "build", projectRoot: root, stateDir, ...codeGraphExecOpts(cg) },
    {},
    new Set(),
    Date.now(),
  );
}

test("compaction-reused toolCallId does not let context_fold destroy a new live result", async () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "task" } }]);
    const oldSeq = callTool(db, "r", "call0_0", "read_file", { path: "old.ts" }, { content: "OLD_OUTPUT_MARKER" });
    callTool(db, "r", "call1_0", "run_cmd", { command: "echo pad" }, { stdout: "x".repeat(4000) });

    await compact(db, "r", {
      prefixBytes: "",
      target: 100,
      keepTail: 0,
      mask: { keepTurns: 0, minChars: 100_000 },
      summarize: async () => "summary",
    });

    const live = liveRows(db, "r").map((r) => r.item);
    const usedIds = collectToolCallIds(live);
    let callTurn = live.filter((i) => i.kind === "assistant").length;
    while ([...usedIds].some((id) => id.startsWith(`call${callTurn}_`))) callTurn++;
    const reusedId = `call${callTurn}_0`;
    expect(reusedId).toBe("call0_0");

    const newSeq = callTool(db, "r", reusedId, "read_file", { path: "new.ts" }, { content: "NEW_LIVE_IMPORTANT_DATA" });
    callTool(db, "r", "call1_0", "run_cmd", { command: "echo tail" }, { stdout: "tail" });

    const ctx = { projectRoot: ".", runId: "r", log: db };

    const foldOut = contextFoldTool.run({ handle: `o${oldSeq}`, label: "old output" }, ctx);
    callTool(db, "r", "call2_0", "context_fold", { handle: `o${oldSeq}`, label: "old output" }, foldOut);
    applyStashes(db, "r");

    const liveAfter = liveRows(db, "r")
      .filter((r) => r.item.kind === "tool_result")
      .map((r) => (r.item.kind === "tool_result" ? r.item.content : ""));

    const expanded = contextExpandTool.run({ handle: `o${oldSeq}` }, ctx) as { content: string };
    const listed = contextListTool.run({ kind: "outputs" }, ctx) as { outputs?: string[] };

    expect({
      hasNewLiveData: liveAfter.some((c) => c.includes("NEW_LIVE_IMPORTANT_DATA")),
      oldHandleExpanded: expanded.content.includes("OLD_OUTPUT_MARKER"),
      newSeqListedAsFolded: (listed.outputs ?? []).some((o) => o.startsWith(`o${newSeq} folded`)),
    }).toEqual({
      hasNewLiveData: true,
      oldHandleExpanded: true,
      newSeqListedAsFolded: false,
    });
  } finally {
    db.close();
  }
});

test("sendModelTurn never reuses a generated call id after keepTail=0 compaction", async () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r-compact");
    const rc = makeRunContext(db, "r-compact");
    const provider = createStubProvider(() => [
      { type: "text", delta: '<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>' },
      { type: "finish", reason: "stop" },
    ]);

    const t0 = await sendModelTurn(rc, provider, "loop-1", "task", AbortSignal.timeout(10_000));
    const id0 = t0.turn.proposals[0]!.toolCallId!;
    t0.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t0.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, id0, true, "x".repeat(4000)));
    expect(id0).toBe("call0_0");

    await compact(db, "r-compact", {
      prefixBytes: "",
      target: 100,
      keepTail: 0,
      mask: { keepTurns: 0, minChars: 100_000 },
      summarize: async () => "summary",
    });
    rc.transcript = null;
    rc.stripThinkingBefore = null;

    const t1 = await sendModelTurn(rc, provider, "loop-1", undefined, AbortSignal.timeout(10_000));
    const id1 = t1.turn.proposals[0]!.toolCallId!;
    expect(id1).not.toBe(id0);
    expect(id1).toBe("call1_0");
  } finally {
    db.close();
  }
});

test("sendModelTurn avoids ids from fork parent before cut and ignores ids after cut", async () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "parent");
    appendTranscript(db, "parent", [{ source: "user", item: { kind: "user_text", text: "task" } }]);
    callTool(db, "parent", "call0_0", "read_file", { path: "a.ts" }, { content: "parent-0" });
    const cut = appendEvent(db, "parent", "checkpoint.created", { label: "cut" }, { actor: "kernel" });
    // Continuation past cut must not affect the fork's id allocation.
    callTool(db, "parent", "call1_0", "read_file", { path: "b.ts" }, { content: "after-cut" });

    startRun(db, "child");
    appendEvent(db, "child", "session.handover", { fromRunId: "parent", cut: { runId: "parent", eventId: cut.id, seq: cut.seq } }, { actor: "kernel" });
    appendTranscript(db, "child", [{ source: "harness", item: { kind: "summary", text: "carried" } }]);

    const rc = makeRunContext(db, "child");
    const provider = createStubProvider(() => [
      { type: "text", delta: '<tool_call>{"name":"read_file","arguments":{"path":"a.ts"}}</tool_call>' },
      { type: "finish", reason: "stop" },
    ]);

    const t = await sendModelTurn(rc, provider, "loop-1", undefined, AbortSignal.timeout(10_000));
    expect(t.turn.proposals[0]!.toolCallId).toBe("call1_0");
  } finally {
    db.close();
  }
});
