import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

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
    const desugared = desugarManifest(manifest, { projectRoot: root });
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
