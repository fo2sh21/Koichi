import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction, summarySender } from "../src/graph/engine/compact-run.ts";
import { appendToolResult, noteAppended, pinnedSession, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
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
    const desugared = desugarManifest(loopManifest, { registry: defaultRegistry(), projectRoot: root });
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

describe("rt2-summary-sender-pinned-session", () => {
  describe("summarySender bypasses pinnedSession(rc)", () => {
    test("summarySender on a resumed RunContext reads sessionId from the event log via pinnedSession(rc) and sends x-opencode-session", async () => {
      const base = mkdtempSync(join(tmpdir(), "lma-r2d-sess-"));
      dirs.push(base);
      const root = join(base, "proj");
      const stateDir = join(base, "state");
      mkdirSync(root, { recursive: true });
      mkdirSync(stateDir, { recursive: true });

      const manifest: GraphManifestSpec = {
        id: "sess-compact",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "loop-1",
        nodes: [
          { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
          { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "loop-1", to: "stop-1" }],
      };

      const db = openLog(":memory:");
      startRun(db, "r-sess");
      const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
      const persisted = {
        v: 2 as const,
        runId: "r-sess",
        manifest,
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

      // Turn 1 logs model.request with sessionId into the event log.
      const rc1 = new RunContext(db, desugared, persisted, { mode: "build", projectRoot: root, stateDir, profile: OPENCODE_GO }, {}, new Set(), 0);
      const p1 = createStubProvider([stubTurn({ calls: [{ id: "c0", name: "read_file", args: { path: "a.txt" } }] })]);
      const t0 = await sendModelTurn(rc1, p1, "loop-1", "start", AbortSignal.timeout(5_000));
      t0.record({ nodeId: "loop-1", proposalCount: 1, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
      appendTranscript(db, "r-sess", [{ source: "tool", item: { kind: "tool_result", toolCallId: "c0", ok: true, content: "x".repeat(5_000) } }]);

      const turn1Header = p1.requests[0]!.headers?.["x-opencode-session"];
      expect(typeof turn1Header).toBe("string");

      // Resumed RunContext (where persisted.sessionId is absent, so pinnedSession reads the event log) runs compaction first.
      const rc2 = new RunContext(db, desugared, persisted, { mode: "build", projectRoot: root, stateDir, profile: OPENCODE_GO }, {}, new Set(), 0);
      const p2 = createStubProvider([stubTurn({ text: SUMMARY })]);
      const comp = await runCompaction(rc2, p2, "loop-1", 2, { reminderTokens: 500 }, AbortSignal.timeout(5_000));
      expect(comp.ok).toBe(true);

      expect(p2.requests[0]!.headers?.["x-opencode-session"]).toBe(turn1Header);
      const sumReqEv = readRun(db, "r-sess").find((e) => e.kind === "model.request" && JSON.parse(e.payload).purpose === "summary")!;
      expect(JSON.parse(sumReqEv.payload).sessionId).toBe(turn1Header);
      db.close();
    });
  });
});

describe("rt3-pinned-session-summary-first", () => {
  describe("rt3: summary-first run splits the pinned session", () => {
    test("a summary logged before any model turn pins the resumed session instead of minting a new one", async () => {
      const base = mkdtempSync(join(tmpdir(), "r3d-sessfirst-"));
      try {
        const root = join(base, "proj");
        const stateDir = join(base, "state");
        mkdirSync(root, { recursive: true });
        mkdirSync(stateDir, { recursive: true });

        const manifest: GraphManifestSpec = {
          id: "sess-first",
          version: "1.0.0",
          tier: "direct",
          entryNodeId: "loop-1",
          nodes: [
            { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
            { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
          ],
          edges: [{ from: "loop-1", to: "stop-1" }],
        };
        const runId = "r-sess-first";
        const db = openLog(":memory:");
        try {
          startRun(db, runId);
          const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
          const persisted = {
            v: 2 as const,
            runId,
            manifest,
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
          const opts = { mode: "build" as const, projectRoot: root, stateDir, profile: OPENCODE_GO };

          const rc1 = new RunContext(db, desugared, persisted, opts, {}, new Set(), 0);
          const stub = createStubProvider([stubTurn({ text: SUMMARY })]);
          const send = summarySender(rc1, stub, "loop-1", new AbortController().signal);
          const res = await send([], "whole");
          expect(res.error).toBeUndefined();

          const logged = readRun(db, runId).find((e) => e.kind === "model.request");
          const s1 = (JSON.parse(logged!.payload) as { sessionId?: unknown }).sessionId as string;
          expect(typeof s1).toBe("string");

          const rc2 = new RunContext(db, desugared, persisted, opts, {}, new Set(), 0);
          const s2 = pinnedSession(rc2);
          expect(s2).toBe(s1);
        } finally {
          db.close();
        }
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  });
});
