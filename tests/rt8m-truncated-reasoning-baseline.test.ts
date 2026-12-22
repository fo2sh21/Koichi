import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { ingestTranscriptItems } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { governorTokens } from "../src/graph/engine/governor-check.ts";
import { sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { createStubProvider } from "../src/providers/stub.ts";
import type { StreamEvent } from "../src/providers/types.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "rt8m-truncated-reasoning",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function makeEnv(runId: string) {
  const base = mkdtempSync(join(tmpdir(), "rt8m-truncated-"));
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
    profile: localProfile("http://localhost:1", { instructionFiles: "off", governor: { effectiveWindow: 200_000, softWindow: 200_000 } }),
  };
  const newRc = () => new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
  return { db, newRc };
}

test("dropped truncated reasoning does not count as baseline output tokens after resume", async () => {
  const { db, newRc } = makeEnv("r-truncated");
  try {
    const rc1 = newRc();
    const p = createStubProvider([
      [
        { type: "reasoning", delta: "thinking..." },
        { type: "usage", usage: { inputTokens: 1_000, outputTokens: 64_000 } },
        { type: "finish", reason: "length" },
      ] as StreamEvent[],
    ]);
    const sent = await sendModelTurn(rc1, p, "loop-1", "hi", AbortSignal.timeout(10_000));
    sent.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    expect(governorTokens(rc1)).toBe(1_000);
    const response = readRun(db, "r-truncated").find((e) => e.kind === "model.response")!;
    expect((JSON.parse(response.payload) as { baselineOutputTokens?: number }).baselineOutputTokens).toBe(0);

    const rc2 = newRc();
    expect(governorTokens(rc2)).toBe(1_000);
  } finally {
    db.close();
  }
});

test("normal responses keep model.response payload unchanged and restore output tokens", async () => {
  const { db, newRc } = makeEnv("r-normal");
  try {
    const rc1 = newRc();
    const p = createStubProvider([
      [
        { type: "text", delta: "ok" },
        { type: "usage", usage: { inputTokens: 1_000, outputTokens: 500 } },
        { type: "finish", reason: "stop" },
      ] as StreamEvent[],
    ]);
    const sent = await sendModelTurn(rc1, p, "loop-1", "hi", AbortSignal.timeout(10_000));
    sent.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "completed", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    const response = readRun(db, "r-normal").find((e) => e.kind === "model.response")!;
    expect("baselineOutputTokens" in (JSON.parse(response.payload) as Record<string, unknown>)).toBe(false);
    expect(governorTokens(newRc())).toBe(governorTokens(rc1));
  } finally {
    db.close();
  }
});

test("an old model.response log without the field counts its output tokens as before", () => {
  const { db, newRc } = makeEnv("r-old");
  try {
    appendEvent(
      db,
      "r-old",
      "model.response",
      { nodeId: "loop-1", blobRef: "blob", finishReason: "stop", parsedVia: null, usage: { inputTokens: 1_000, outputTokens: 500 } },
      { actor: "kernel" },
    );
    const stored = ingestTranscriptItems(db, [{ source: "model", item: { kind: "assistant", text: "ok", reasoning: [], toolCalls: [] } }]);
    appendEvent(db, "r-old", "transcript.append", { items: stored.meta }, { actor: "kernel" });
    expect(governorTokens(newRc())).toBe(1_500);
  } finally {
    db.close();
  }
});
