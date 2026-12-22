import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { ingestTranscriptItems } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { checkGovernor } from "../src/graph/engine/governor-check.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import type { GovernorSettings } from "../src/context/governor.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "rt8m-empty-compaction",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function makeEnv(runId: string, governor: GovernorSettings) {
  const base = mkdtempSync(join(tmpdir(), "rt8m-empty-compaction-"));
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
    profile: localProfile("http://localhost:1", { instructionFiles: "off", governor }),
  };
  const newRc = () => new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
  const appendTranscript = (text: string) => {
    const stored = ingestTranscriptItems(db, [{ source: "user", item: { kind: "user_text", text } }]);
    appendEvent(db, runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
  };
  return { db, newRc, appendTranscript };
}

test("empty level-2 compaction stays suppressed across resume until the transcript changes", async () => {
  const { db, newRc, appendTranscript } = makeEnv("r-l2", { effectiveWindow: 100_000, softWindow: 40_000 });
  try {
    appendTranscript("h".repeat(55_000));
    const rc1 = newRc();
    const out = await governBeforeTurn(rc1, createStubProvider([stubTurn({ text: "ok" })]), "loop-1", "loop-1", []);
    expect(out).toBeNull();
    expect(rc1.emptyCompactionMark).not.toBeNull();
    expect(readRun(db, "r-l2").filter((e) => e.kind === "governor.compaction_empty").length).toBe(1);

    const resumed = newRc();
    expect(checkGovernor(resumed).compactLevel).toBe(0);
    expect(resumed.emptyCompactionMark).toBe(rc1.emptyCompactionMark);

    appendTranscript("more");
    expect(checkGovernor(newRc()).compactLevel).toBe(2);
  } finally {
    db.close();
  }
});

test("empty level-1 compaction is guarded and survives resume", async () => {
  const { db, newRc, appendTranscript } = makeEnv("r-l1", { effectiveWindow: 100_000, softWindow: 100_000, reminderTokens: 10_000 });
  try {
    appendTranscript("h".repeat(36_000));
    const rc = newRc();
    rc.stepEnded = true;
    const out = await governBeforeTurn(rc, createStubProvider([stubTurn({ text: "ok" })]), "loop-1", "loop-1", []);
    expect(out).toBeNull();
    expect(rc.emptyCompactionMark).not.toBeNull();

    rc.stepEnded = true;
    expect(checkGovernor(rc).compactLevel).toBe(0);

    appendEvent(db, "r-l1", "model.turn", { proposalCount: 0, brokenCallCount: 0 }, { actor: "kernel" });
    const resumed = newRc();
    expect(checkGovernor(resumed).compactLevel).toBe(0);

    appendTranscript("more");
    appendEvent(db, "r-l1", "model.turn", { proposalCount: 0, brokenCallCount: 0 }, { actor: "kernel" });
    expect(checkGovernor(newRc()).compactLevel).toBe(1);
  } finally {
    db.close();
  }
});

test("an old log without a compaction_empty event restores as before", () => {
  const { db, newRc, appendTranscript } = makeEnv("r-old", { effectiveWindow: 100_000, softWindow: 40_000 });
  try {
    appendTranscript("h".repeat(55_000));
    appendEvent(db, "r-old", "governor.level", { level: 2, action: "compact_soon", tokens: 18_000 }, { actor: "kernel" });
    const resumed = newRc();
    expect(checkGovernor(resumed).compactLevel).toBe(2);
  } finally {
    db.close();
  }
});
