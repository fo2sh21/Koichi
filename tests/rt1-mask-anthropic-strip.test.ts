import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maskTranscript } from "../src/context/mask.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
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

function makeContext(runId: string, profile: DialectProfile) {
  const base = mkdtempSync(join(tmpdir(), "lma-rt1-a1-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  dbs.push(db);
  startRun(db, runId);
  const manifest: GraphManifestSpec = {
    id: "repro-mask-strip",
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
  return { db, root, stateDir, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

describe("Repro 1: maskTranscript on Anthropic leaves re-appended assistant thinking unstripped", () => {
  test("Anthropic mock server accepts turn after mask rewrite with a following assistant turn", async () => {
    const profile: DialectProfile = { ...ANTHROPIC, instructionFiles: "off" };
    const { db, root, stateDir, rc } = makeContext("repro-a1", profile);

    const mock = createAnthropicMockServer([
      {
        blocks: [
          { type: "thinking", thinking: "t0" },
          { type: "text", text: "step 0" },
          { type: "tool_use", id: "toolu_0", name: "read_file", input: { path: "big.txt" } },
        ],
      },
      {
        blocks: [
          { type: "thinking", thinking: "t1" },
          { type: "text", text: "step 1" },
          { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "small.txt" } },
        ],
      },
      {
        blocks: [
          { type: "thinking", thinking: "t2" },
          { type: "text", text: "done" },
        ],
      },
    ]);
    const provider = makeAnthropicProvider(mock, profile);

    const t0 = await sendModelTurn(rc, provider, "loop-1", "go", AbortSignal.timeout(10_000));
    t0.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t0.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "toolu_0", true, "X".repeat(3_000)));

    const t1 = await sendModelTurn(rc, provider, "loop-1", undefined, AbortSignal.timeout(10_000));
    t1.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t1.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "toolu_1", true, "small"));

    const masked = maskTranscript(db, "repro-a1", { keepTurns: 1, minChars: 2_000 });
    expect(masked).not.toBeNull();

    const resumed = new RunContext(db, rc.desugared, rc.persisted, { mode: "build", projectRoot: root, stateDir, profile }, {}, new Set(), Date.now());
    const t2 = await sendModelTurn(resumed, provider, "loop-1", undefined, AbortSignal.timeout(10_000));
    expect(t2.turn.finalAnswer).toBe("done");
    expect(mock.requests.every((r) => r.status === 200)).toBe(true);
  });
});
