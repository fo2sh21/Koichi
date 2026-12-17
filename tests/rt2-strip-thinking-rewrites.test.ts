import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compact } from "../src/context/compaction.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, applyRewrite, noteAppended, pinnedPrefix, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, type DialectProfile } from "../src/providers/profiles.ts";
import { makeAnthropicProvider } from "./anthropic/helpers.ts";
import { createAnthropicMockServer } from "./anthropic/mock-server.ts";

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

function makeContext(runId: string) {
  const profile: DialectProfile = { ...ANTHROPIC, instructionFiles: "off" };
  const base = mkdtempSync(join(tmpdir(), "lma-r2-a4-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  dbs.push(db);
  startRun(db, runId);
  const manifest: GraphManifestSpec = {
    id: "repro-fold-strip",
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
    cursor: {
      currentNodeId: null,
      frames: [],
      stateEntries: [],
      observations: [],
      trackedPaths: [],
      consecutiveFailures: 0,
      callHistory: [],
      repairCounts: [],
      pendingProposal: null,
    },
  };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, profile };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

describe("rt2: computeStripThinkingBefore strips at every rewrite kind", () => {
  test("a fold rewrite strips thinking from kept assistant turns on Anthropic instead of returning 0 and causing HTTP 400", async () => {
    const { db, rc } = makeContext("r2-a4-fold");
    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "t0" }, { type: "text", text: "step 0" }, { type: "tool_use", id: "c0", name: "read_file", input: { path: "a" } }] },
      { blocks: [{ type: "thinking", thinking: "t1" }, { type: "text", text: "step 1" }, { type: "tool_use", id: "c1", name: "read_file", input: { path: "b" } }] },
      { blocks: [{ type: "thinking", thinking: "t2" }, { type: "text", text: "done" }] },
    ]);
    const provider = makeAnthropicProvider(mock, { ...ANTHROPIC, instructionFiles: "off" });

    const t0 = await sendModelTurn(rc, provider, "loop-1", "go", AbortSignal.timeout(10_000));
    t0.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t0.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "c0", true, "raw result 0"));

    const t1 = await sendModelTurn(rc, provider, "loop-1", undefined, AbortSignal.timeout(10_000));
    t1.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t1.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "c1", true, "raw result 1"));

    const rows = projectedTranscript(db, "r2-a4-fold").filter((r) => r.superseded_by === null);
    const fromFirstResult = rows.slice(2);
    applyRewrite(rc, {
      kind: "fold",
      reason: "folded subtask output into ledger",
      supersedes: fromFirstResult.map((r) => ({ seq: r.seq, idx: r.idx })),
      entries: [
        { source: "harness", item: { kind: "tool_result", toolCallId: "c0", ok: true, content: "folded result 0" } },
        ...fromFirstResult.slice(1).map((r) => ({ source: r.source as "model" | "tool", item: loadTranscriptItem(db, r.blob_ref) })),
      ],
    });

    const t2 = await sendModelTurn(rc, provider, "loop-1", undefined, AbortSignal.timeout(10_000));
    expect(t2.turn.finalAnswer).toBe("done");
    expect(mock.requests.every((r) => r.status === 200)).toBe(true);
  });

  test("a compaction rewrite that keeps a tail strips thinking from the kept assistant turn on Anthropic", async () => {
    const { db, rc } = makeContext("r2-a4-compact-tail");
    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "t0" }, { type: "text", text: "step 0" }, { type: "tool_use", id: "c0", name: "read_file", input: { path: "a" } }] },
      { blocks: [{ type: "thinking", thinking: "t1" }, { type: "text", text: "step 1" }, { type: "tool_use", id: "c1", name: "read_file", input: { path: "b" } }] },
      { blocks: [{ type: "thinking", thinking: "t2" }, { type: "text", text: "done" }] },
    ]);
    const provider = makeAnthropicProvider(mock, { ...ANTHROPIC, instructionFiles: "off" });

    const t0 = await sendModelTurn(rc, provider, "loop-1", "go", AbortSignal.timeout(10_000));
    t0.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t0.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "c0", true, "res0"));

    const t1 = await sendModelTurn(rc, provider, "loop-1", undefined, AbortSignal.timeout(10_000));
    t1.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t1.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "c1", true, "res1"));

    const summaryText = SUMMARY_SECTIONS.map((s) => `## ${s}\nok`).join("\n");
    await compact(db, "r2-a4-compact-tail", {
      prefixBytes: pinnedPrefix(rc).bytes,
      target: 10,
      mask: { keepTurns: 3, minChars: 2_000 },
      keepTail: 2,
      strategies: ["summarize"],
      summarize: async () => summaryText,
    });
    rc.transcript = null;
    rc.stripThinkingBefore = null;

    await sendModelTurn(rc, provider, "loop-1", undefined, AbortSignal.timeout(10_000)).catch(() => {});
    const req2Msgs = mock.requests[2]!.body.messages as { role: string; content: { type: string }[] }[];
    const assistantMsgs = req2Msgs.filter((m) => m.role === "assistant");
    expect(assistantMsgs.length).toBeGreaterThan(0);
    for (const m of assistantMsgs) {
      expect(m.content.some((b) => b.type === "thinking")).toBe(false);
    }
  });
});
