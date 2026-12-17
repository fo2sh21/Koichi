import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC } from "../src/providers/profiles.ts";
import { createStubProvider } from "../src/providers/stub.ts";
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

function makeScratch(prefix: string) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function makeRc(runId: string) {
  const { root, stateDir } = makeScratch("lma-r2-a1-");
  writeFileSync(join(root, "AGENTS.md"), "rules v1");
  const db = openLog(":memory:");
  dbs.push(db);
  startRun(db, runId);
  const manifest: GraphManifestSpec = {
    id: "repro-r2-a1",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "r1",
    nodes: [
      { id: "r1", kind: "reason", declaredEffectClass: "read", prompt: "phase 1" },
      { id: "r2", kind: "reason", declaredEffectClass: "read", prompt: "phase 2" },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [
      { from: "r1", to: "r2" },
      { from: "r2", to: "stop-1" },
    ],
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
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, profile: ANTHROPIC };
  const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
  return { db, root, stateDir, rc };
}

describe("rt2: instruction_update ordering, transaction atomicity, and already-stripped skip", () => {
  test("mid-run instruction_update with a new node prompt does not put hfile assistant turn before the new user_text prompt", async () => {
    const { db, root, rc } = makeRc("r2-a1-order");
    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "t0" }, { type: "text", text: "phase 1 complete" }] },
      { blocks: [{ type: "thinking", thinking: "t1" }, { type: "text", text: "phase 2 complete" }] },
    ]);
    const provider = makeAnthropicProvider(mock, ANTHROPIC);

    const t0 = await sendModelTurn(rc, provider, "r1", "phase 1", AbortSignal.timeout(10_000));
    t0.record({ nodeId: "r1", proposalCount: 0, stopReason: t0.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    writeFileSync(join(root, "AGENTS.md"), "rules v2");

    const t1 = await sendModelTurn(rc, provider, "r2", "phase 2", AbortSignal.timeout(10_000));
    t1.record({ nodeId: "r2", proposalCount: 0, stopReason: t1.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    const req2Msgs = mock.requests[1]!.body.messages as { role: string }[];
    for (let i = 1; i < req2Msgs.length; i++) {
      expect(req2Msgs[i]!.role).not.toBe(req2Msgs[i - 1]!.role);
    }

    const rows = projectedTranscript(db, "r2-a1-order").filter((r) => r.superseded_by === null);
    expect(rows.map((r) => r.item_kind)).toEqual([
      "user_text",
      "assistant",
      "tool_result",
      "assistant",
      "user_text",
      "assistant",
      "tool_result",
      "assistant",
    ]);
  });

  test("sendModelTurn does not commit instruction_update to the database when the provider turn fails", async () => {
    const { db, root, rc } = makeRc("r2-a1-tx");
    let callCount = 0;
    const provider = createStubProvider(
      () => {
        callCount++;
        if (callCount === 1) {
          return [
            { type: "reasoning", field: "thinking", delta: "t0", block: 0, signature: "sig0" },
            { type: "tool_call", index: 1, id: "c0", name: "read_file", args: { path: "a" } },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return [{ type: "error", kind: "server", message: "HTTP 500", status: 500, fallbackEligible: true, attempts: 1 }];
      },
      { wire: "anthropic", passBack: "omit-as-run" },
    );

    const t0 = await sendModelTurn(rc, provider, "r1", "phase 1", AbortSignal.timeout(10_000));
    t0.record({ nodeId: "r1", proposalCount: 1, stopReason: t0.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "c0", true, "ok"));

    const eventsBefore = readRun(db, "r2-a1-tx").length;
    const rowsBefore = projectedTranscript(db, "r2-a1-tx").length;

    writeFileSync(join(root, "AGENTS.md"), "rules v2");
    await expect(sendModelTurn(rc, provider, "r1", undefined, AbortSignal.timeout(10_000))).rejects.toThrow();

    expect(readRun(db, "r2-a1-tx").length).toBe(eventsBefore);
    expect(projectedTranscript(db, "r2-a1-tx").length).toBe(rowsBefore);
  });

  test("hasThinking does not emit a second instruction_update rewrite when all earlier thinking was already stripped", async () => {
    const { db, root, rc } = makeRc("r2-a1-already-stripped");
    let turn = 0;
    const provider = createStubProvider(
      () => {
        turn++;
        if (turn === 1) {
          return [
            { type: "reasoning", field: "thinking", delta: "t0", block: 0, signature: "sig0" },
            { type: "tool_call", index: 1, id: "c0", name: "read_file", args: { path: "a" } },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        if (turn === 2) {
          return [
            { type: "text", delta: "no thinking on turn 2", block: 0 },
            { type: "tool_call", index: 1, id: "c1", name: "read_file", args: { path: "b" } },
            { type: "finish", reason: "tool_calls" },
          ];
        }
        return [
          { type: "text", delta: "done", block: 0 },
          { type: "finish", reason: "stop" },
        ];
      },
      { wire: "anthropic", passBack: "omit-as-run" },
    );

    const t0 = await sendModelTurn(rc, provider, "r1", "phase 1", AbortSignal.timeout(10_000));
    t0.record({ nodeId: "r1", proposalCount: 1, stopReason: t0.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "c0", true, "ok"));

    writeFileSync(join(root, "AGENTS.md"), "rules v2");
    const t1 = await sendModelTurn(rc, provider, "r1", undefined, AbortSignal.timeout(10_000));
    t1.record({ nodeId: "r1", proposalCount: 1, stopReason: t1.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "c1", true, "ok"));

    writeFileSync(join(root, "AGENTS.md"), "rules v3");
    const t2 = await sendModelTurn(rc, provider, "r1", undefined, AbortSignal.timeout(10_000));
    t2.record({ nodeId: "r1", proposalCount: 0, stopReason: t2.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });

    const rewrites = readRun(db, "r2-a1-already-stripped").filter((e) => e.kind === "transcript.rewrite");
    expect(rewrites).toHaveLength(1);
  });

  test("a turn that fails in provider.send must not commit instruction_update to the event log or proj_transcript", async () => {
    const { root, stateDir } = makeScratch("lma-r2d-inst-fail-");
    writeFileSync(join(root, "a.txt"), "alpha");
    const agentsPath = join(root, "AGENTS.md");
    writeFileSync(agentsPath, "rules v1");

    const manifest: GraphManifestSpec = {
      id: "inst-fail-turn",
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
    dbs.push(db);
    let call = 0;
    const provider = createStubProvider(
      () => {
        call++;
        if (call === 1) {
          writeFileSync(agentsPath, "rules v2");
          return [
            { type: "reasoning", field: "thinking", delta: "t0", block: 0, signature: "sig-0" },
            { type: "tool_call", index: 1, id: "c0", name: "read_file", args: { path: "a.txt" } },
            { type: "finish", reason: "tool_calls", rawReason: "tool_use" },
          ];
        }
        return [
          {
            type: "error",
            kind: "auth",
            status: 401,
            message: "expired auth",
            fallbackEligible: false,
            attempts: 1,
          },
        ];
      },
      { wire: "anthropic", passBack: "omit-as-run" },
    );

    const paused = await runGraph(db, "r-fail", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile: ANTHROPIC,
    });
    expect(paused.status).toBe("paused");
    expect(paused.pauseReason).toBe("provider_error");

    const rewritesWhilePaused = readRun(db, "r-fail").filter((e) => e.kind === "transcript.rewrite");
    expect(rewritesWhilePaused).toHaveLength(0);

    writeFileSync(agentsPath, "rules v1");
    const resumeProv = createStubProvider(
      [
        [
          { type: "text", delta: "done", block: 0 },
          { type: "finish", reason: "stop", rawReason: "end_turn" },
        ],
      ],
      { wire: "anthropic", passBack: "omit-as-run" },
    );
    const resumed = await resumeGraph(db, "r-fail", {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: resumeProv,
      profile: ANTHROPIC,
    });
    expect(resumed.status).toBe("succeeded");
    expect(projectedTranscript(db, "r-fail").filter((r) => r.source === "project_file")).toHaveLength(1);
  });

  test("mid-run instruction_update on a node with a new prompt places user_text before the hfile pair instead of adjacent assistant messages", async () => {
    const { root, stateDir } = makeScratch("lma-r2d-inst-order-");
    writeFileSync(join(root, "a.txt"), "alpha");
    const agentsPath = join(root, "AGENTS.md");
    writeFileSync(agentsPath, "rules v1");

    const manifest: GraphManifestSpec = {
      id: "two-reason-nodes",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "r-1",
      nodes: [
        { id: "r-1", kind: "reason", prompt: "Step 1 prompt" },
        { id: "r-2", kind: "reason", prompt: "Step 2 prompt" },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "r-1", to: "r-2" },
        { from: "r-2", to: "stop-1" },
      ],
    };

    const db = openLog(":memory:");
    dbs.push(db);
    let turn = 0;
    const provider = createStubProvider(
      () => {
        turn++;
        if (turn === 1) {
          writeFileSync(agentsPath, "rules v2");
          return [
            { type: "reasoning", field: "thinking", delta: "thought 1", block: 0, signature: "sig-1" },
            { type: "text", delta: "Step 1 finished", block: 1 },
            { type: "finish", reason: "stop", rawReason: "end_turn" },
          ];
        }
        return [
          { type: "text", delta: "Step 2 finished", block: 0 },
          { type: "finish", reason: "stop", rawReason: "end_turn" },
        ];
      },
      { wire: "anthropic", passBack: "omit-as-run" },
    );

    const out = await runGraph(db, "r-order", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile: ANTHROPIC,
    });
    expect(out.status).toBe("succeeded");

    const req2Msgs = provider.requests[1]!.body.messages as { role: string; content: { type: string; text?: string }[] }[];
    for (let i = 1; i < req2Msgs.length; i++) {
      if (req2Msgs[i - 1]!.role === "assistant") {
        expect(req2Msgs[i]!.role).toBe("user");
      }
    }
  });
});
