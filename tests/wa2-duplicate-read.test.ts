import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { maybeNoteDuplicateRead, noteTextForDuplicateRead } from "../src/graph/engine/duplicate-read-note.ts";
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
    id: "dup-read-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [{ id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } }, { id: "stop-1", kind: "stop", stopDisposition: "succeeded" }],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function setup(runId: string): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-wa2-dupread-"));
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
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

describe("wa2 duplicate read note", () => {
  test("identical repeat of a read tool queues one harness note the model receives", async () => {
    const { rc } = setup("dup-read");
    const sig = 'read_file:{"path":"hello.txt"}';
    rc.callHistory.push({ sig, resultHash: "h1" });
    maybeNoteDuplicateRead(rc, "read_file", sig, "h1");
    expect(rc.pendingNotes).toHaveLength(0);
    rc.callHistory.push({ sig, resultHash: "h1" });
    maybeNoteDuplicateRead(rc, "read_file", sig, "h1");
    maybeNoteDuplicateRead(rc, "read_file", sig, "h1");
    expect(rc.pendingNotes).toHaveLength(1);
    const provider = createStubProvider(() => stubTurn({ text: "done" }));
    await sendModelTurn(rc, provider, "loop-1", "go", AbortSignal.timeout(30000));
    expect(JSON.stringify(provider.requests[0].body)).toContain(noteTextForDuplicateRead("read_file"));
  });

  test("same call with different output queues no note", () => {
    const { rc } = setup("dup-read-hash");
    rc.callHistory.push({ sig: "read_file:{}", resultHash: "h1" });
    maybeNoteDuplicateRead(rc, "read_file", "read_file:{}", "h2");
    expect(rc.pendingNotes).toHaveLength(0);
  });

  test("identical repeat of a non-read tool queues no note", () => {
    const { rc } = setup("dup-read-write");
    rc.callHistory.push({ sig: "write_file:{}", resultHash: "h1" });
    maybeNoteDuplicateRead(rc, "write_file", "write_file:{}", "h1");
    expect(rc.pendingNotes).toHaveLength(0);
  });
});
