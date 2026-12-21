import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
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

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "a3-empty-compact",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

test("#331: level 2 compaction returning steps=[] and underTarget=false does not rerun until the transcript changes", async () => {
  const base = mkdtempSync(join(tmpdir(), "rt7-a3-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  try {
    startRun(db, "a3-run");
    const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
    const persisted: PersistedGraphState = {
      v: 2,
      runId: "a3-run",
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: { currentNodeId: "loop-1", frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
    };
    const opts: GraphExecutorOptions = {
      mode: "build",
      projectRoot: root,
      stateDir,
      profile: localProfile("http://localhost:1", { instructionFiles: "off", governor: { effectiveWindow: 100_000, softWindow: 40_000 } }),
    };
    const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());

    const stored = ingestTranscriptItems(db, [{ source: "user", item: { kind: "user_text", text: "h".repeat(55_000) } }]);
    appendEvent(db, "a3-run", "transcript.append", { items: stored.meta }, { actor: "kernel" });

    const p = createStubProvider([stubTurn({ text: "ok" })]);
    const out1 = await governBeforeTurn(rc, p, "loop-1", "loop-1", []);
    expect(out1).toBeNull();

    const nextCheck = checkGovernor(rc);
    expect(nextCheck.compactLevel).toBe(0);

    const more = ingestTranscriptItems(db, [{ source: "user", item: { kind: "user_text", text: "more" } }]);
    appendEvent(db, "a3-run", "transcript.append", { items: more.meta }, { actor: "kernel" });
    expect(checkGovernor(rc).compactLevel).toBe(2);
  } finally {
    db.close();
  }
});
