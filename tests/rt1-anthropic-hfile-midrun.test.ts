import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC } from "../src/providers/profiles.ts";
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

describe("Repro 7: Mid-run AGENTS.md edit on Anthropic injects unthinking synthetic assistant turn after thinking", () => {
  test("editing AGENTS.md after a thinking turn does not trigger 400 signature mismatch", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-rt1-a7-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "AGENTS.md"), "rules v1");
    const db = openLog(":memory:");
    dbs.push(db);
    startRun(db, "repro-a7");

    const manifest: GraphManifestSpec = {
      id: "repro-anth-hfile",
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
      runId: "repro-a7",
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
    const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, profile: ANTHROPIC };
    const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());

    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "t0" }, { type: "text", text: "step 0" }, { type: "tool_use", id: "c0", name: "read_file", input: { path: "a" } }] },
      { blocks: [{ type: "thinking", thinking: "t1" }, { type: "text", text: "done" }] },
    ]);
    const provider = makeAnthropicProvider(mock, ANTHROPIC);

    const t0 = await sendModelTurn(rc, provider, "loop-1", "go", AbortSignal.timeout(10_000));
    t0.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t0.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "c0", true, "ok"));

    writeFileSync(join(root, "AGENTS.md"), "rules v2");

    const t1 = await sendModelTurn(rc, provider, "loop-1", undefined, AbortSignal.timeout(10_000));
    expect(t1.turn.finalAnswer).toBe("done");
    expect(mock.requests.every((r) => r.status === 200)).toBe(true);
  });
});
