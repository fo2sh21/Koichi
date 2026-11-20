import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const isSummaryRequest = (r: CompiledRequest) =>
  String((r.body.messages as { content?: unknown }[]).at(-1)?.content ?? "").includes("Stop working on the task");

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = mkdtempSync(join(tmpdir(), `r2-b-scrubmark-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  return { db: openLog(":memory:"), root, stateDir };
}

const loopManifest: GraphManifestSpec = {
  id: "r2-scrub-mark-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      prompt: "start task",
      maxIterations: 5,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

describe("repro: scrub_removal rewrite leaves summarySender skips pinnedSession", () => {
  test("summarySender sends x-opencode-session on OPENCODE_GO even when rc.sessionId is not yet cached in RunContext", async () => {
    const { db, root, stateDir } = setup("summary-session");
    const runId = "r-sum-session";
    // Start a run where Turn 1 runs under OPENCODE_GO (logging sessionId in model.request),
    // and then a fresh RunContext (without persisted.sessionId populated) runs compaction before sendModelTurn.
    const p1 = createStubProvider(
      [
        stubTurn({
          calls: [{ id: "c1", name: "read_file", args: { path: "a.txt" } }],
          usage: { inputTokens: 9_000, outputTokens: 100 },
        }),
        stubTurn({ text: "done" }),
      ],
      { passBack: "none" },
    );
    const goProfile = {
      ...OPENCODE_GO,
      passBack: "none" as const,
      instructionFiles: "off" as const,
      governor: { effectiveWindow: 10_000 },
    };

    startRun(db, runId);
    const desugared = desugarManifest(loopManifest, { projectRoot: root });
    const persisted: PersistedGraphState = {
      v: 2,
      runId,
      manifest: loopManifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: {
        currentNodeId: "loop-1",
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
    const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, profile: goProfile };
    const rc1 = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
    const sent = await sendModelTurn(rc1, p1, "loop-1", "start task", AbortSignal.timeout(10_000));
    sent.record(
      { nodeId: "loop-1", proposalCount: 1, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 },
      { actor: "model" },
    );
    noteAppended(rc1, appendToolResult(rc1, "c1", true, "x".repeat(6_000)));
    const firstSessionHeader = p1.requests[0]!.headers?.["x-opencode-session"];
    expect(typeof firstSessionHeader).toBe("string");

    // Simulate a fresh RunContext (e.g. constructed without persisted.sessionId, or compacting before sendModelTurn).
    // pinnedSession(rc) recovers the sessionId from model.request in the log, but summarySender ignores pinnedSession(rc).
    const { governBeforeTurn } = await import("../src/graph/engine/govern-turn.ts");
    const rc2 = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
    const p2 = createStubProvider(
      (req) => (isSummaryRequest(req) ? stubTurn({ text: SUMMARY }) : stubTurn({ text: "done" })),
      { passBack: "none" },
    );
    await governBeforeTurn(rc2, p2, "loop-1", "loop-1", []);
    const summaryReq = p2.requests.find(isSummaryRequest)!;
    expect(summaryReq).toBeDefined();
    expect(summaryReq.headers?.["x-opencode-session"]).toBe(firstSessionHeader);
    db.close();
  });
});
