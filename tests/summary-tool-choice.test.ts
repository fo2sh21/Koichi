import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const isSummaryRequest = (r: CompiledRequest) =>
  String((r.body.messages as { content?: unknown }[]).at(-1)?.content ?? "").includes("Stop working on the task");

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "summary-tool-choice",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt: "start task", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

describe("summary requests forbid tool calls", () => {
  test("compile sets tool_choice none only when asked, keeping tools and messages", () => {
    const prefix = compilePrefix(defaultRegistry());
    const items = [{ kind: "user_text" as const, text: "hi" }];
    const plain = compile(prefix, items, { passBack: "required", profile: OPENCODE_GO });
    const none = compile(prefix, items, { passBack: "required", profile: OPENCODE_GO, noToolCalls: true });
    expect("tool_choice" in plain.body).toBe(false);
    expect(none.body.tool_choice).toBe("none");
    expect(none.body.tools).toEqual(plain.body.tools);
    expect(none.body.messages).toEqual(plain.body.messages);
  });

  test("anthropic requests are unchanged, so their message cache survives", () => {
    const prefix = compilePrefix(defaultRegistry());
    const items = [{ kind: "user_text" as const, text: "hi" }];
    const plain = compile(prefix, items, { passBack: "omit-as-run", profile: ANTHROPIC });
    const none = compile(prefix, items, { passBack: "omit-as-run", profile: ANTHROPIC, noToolCalls: true });
    expect(none.body).toEqual(plain.body);
  });

  test("a compaction sends its summary with tool_choice none and normal turns without it", async () => {
    const base = mkdtempSync(join(tmpdir(), "summary-tool-choice-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "a.txt"), "alpha");
    const db = openLog(":memory:");
    const runId = "r-summary-tool-choice";
    startRun(db, runId);
    const desugared = desugarManifest(manifest, { projectRoot: root });
    const persisted: PersistedGraphState = {
      v: 2,
      runId,
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: { currentNodeId: "loop-1", frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
    };
    const profile = { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const, governor: { effectiveWindow: 10_000 } };
    const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, profile };
    const p1 = createStubProvider(
      [stubTurn({ calls: [{ id: "c1", name: "read_file", args: { path: "a.txt" } }], usage: { inputTokens: 9_000, outputTokens: 100 } }), stubTurn({ text: "done" })],
      { passBack: "none" },
    );
    const rc1 = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
    const sent = await sendModelTurn(rc1, p1, "loop-1", "start task", AbortSignal.timeout(10_000));
    sent.record({ nodeId: "loop-1", proposalCount: 1, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc1, appendToolResult(rc1, "c1", true, "x".repeat(6_000)));
    expect("tool_choice" in p1.requests[0]!.body).toBe(false);
    const rc2 = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
    const p2 = createStubProvider((req) => (isSummaryRequest(req) ? stubTurn({ text: SUMMARY }) : stubTurn({ text: "done" })), { passBack: "none" });
    await governBeforeTurn(rc2, p2, "loop-1", "loop-1", []);
    const summaryReq = p2.requests.find(isSummaryRequest);
    expect(summaryReq?.body.tool_choice).toBe("none");
    db.close();
  });
});
