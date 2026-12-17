import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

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

function loop(): GraphManifestSpec {
  return {
    id: "scratch-dedupe-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [{ id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } }, { id: "stop-1", kind: "stop", stopDisposition: "succeeded" }],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function setup(runId: string, scratchDir: string): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-wa2-scratch-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  dbs.push(db);
  startRun(db, runId);
  const spec = loop();
  const desugared = desugarManifest(spec, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    runId,
    manifest: spec,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
  };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, scratchDir };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

describe("wa2 scratch note dedupe", () => {
  test("scratch note is added at most once per session transcript", async () => {
    const scratchDir = join(homedir(), "lma-wa2-scratch");
    const { rc } = setup("scratch-dedupe", scratchDir);
    const provider = createStubProvider(() => stubTurn({ text: "done" }));
    for (let t = 0; t < 3; t++) {
      const sent = await sendModelTurn(rc, provider, "loop-1", t === 0 ? "go" : undefined, AbortSignal.timeout(30000));
      sent.record(
        { nodeId: "loop-1", proposalCount: 0, stopReason: sent.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 },
        { actor: "model" },
      );
    }
    const notes = (rc.transcript ?? []).filter((i) => i.kind === "note" && i.text.startsWith("Scratch folder:"));
    expect(notes).toHaveLength(1);
  });
});
