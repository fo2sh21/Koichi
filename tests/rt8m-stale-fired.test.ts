import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { ingestTranscriptItems } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { checkGovernor } from "../src/graph/engine/governor-check.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import type { GovernorSettings } from "../src/context/governor.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "rt8m-stale-fired",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function setup(runId: string, priorLevel: 1 | 2 | 3, governor: GovernorSettings) {
  const base = mkdtempSync(join(tmpdir(), "rt8m-stale-fired-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, runId);
  const action = priorLevel === 1 ? "remind" : priorLevel === 2 ? "compact_soon" : "compact_now";
  appendEvent(db, runId, "governor.level", { level: priorLevel, action, tokens: 250_000 }, { actor: "kernel" });
  const stored = ingestTranscriptItems(db, [{ source: "user", item: { kind: "user_text", text: "x".repeat(750_000) } }]);
  appendEvent(db, runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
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
  const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
  return { db, rc };
}

test("resume to a larger window fires the level-1 reminder after clamping stale fired", () => {
  const { db, rc } = setup("r-larger", 2, { effectiveWindow: 1_000_000, softWindow: 1_000_000 });
  try {
    const check = checkGovernor(rc);
    expect(check.level).toBe(1);
    expect(rc.governorFired).toBe(1);
    expect(check.fired).toBe("remind");
    expect(rc.pendingNotes.length).toBe(1);

    const again = checkGovernor(rc);
    expect(again.fired).toBeUndefined();
    expect(rc.pendingNotes.length).toBe(1);
  } finally {
    db.close();
  }
});

test("resume to a smaller window raises the level and fires the new action", () => {
  const { db, rc } = setup("r-smaller", 1, { effectiveWindow: 400_000, softWindow: 400_000 });
  try {
    const check = checkGovernor(rc);
    expect(check.level).toBe(2);
    expect(rc.governorFired).toBe(2);
    expect(check.fired).toBe("compact_soon");
    expect(rc.governorPending).toBe(2);
  } finally {
    db.close();
  }
});

test("resume to the same window does not repeat the level-1 reminder", () => {
  const { db, rc } = setup("r-same", 1, { effectiveWindow: 1_000_000, softWindow: 1_000_000 });
  try {
    const check = checkGovernor(rc);
    expect(check.level).toBe(1);
    expect(check.fired).toBeUndefined();
    expect(rc.governorFired).toBe(1);
    expect(rc.pendingNotes.length).toBe(0);
    expect(readRun(db, "r-same").filter((e) => e.kind === "governor.level").length).toBe(1);
  } finally {
    db.close();
  }
});
