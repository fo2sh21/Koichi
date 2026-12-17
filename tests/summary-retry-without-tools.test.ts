import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile } from "../src/context/compiler.ts";
import { summarizerPrefix } from "../src/context/summary-flatten.ts";
import { SUMMARY_SECTIONS, summarize, type SummarySend } from "../src/context/summary.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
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

describe("a summary that calls a tool is retried without tools", () => {
  test("the summarizer prefix compiles to a request with no tools", () => {
    const req = compile(summarizerPrefix(), [{ kind: "user_text", text: "hi" }], { passBack: "required", profile: OPENCODE_GO });
    expect("tools" in req.body).toBe(false);
    expect(req.toolNames).toEqual([]);
    expect(JSON.stringify(req.body.messages)).toContain("no tools");
  });

  test("after a reply that called a tool, summarize retries on a flattened log with no tools", async () => {
    const seen: (boolean | undefined)[] = [];
    const kinds: string[][] = [];
    const replies = [{ text: "", toolCalls: 1 }, { text: SUMMARY, toolCalls: 0 }];
    const send: SummarySend = async (items, _stage, opts) => {
      seen.push(opts?.noTools);
      kinds.push(items.map((i) => i.kind));
      return replies.shift()!;
    };
    const history = [
      { kind: "user_text" as const, text: "task" },
      { kind: "assistant" as const, text: "", reasoning: [], toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a.txt" } }] },
      { kind: "tool_result" as const, toolCallId: "c1", ok: true, content: "alpha" },
    ];
    const out = await summarize(send, history);
    expect(out.text).toContain("## Goal");
    expect(seen).toEqual([undefined, true]);
    expect(kinds).toEqual([["user_text", "assistant", "tool_result", "note"], ["prior_context", "note"]]);
  });

  test("a compaction keeps tools on the first summary request and drops them on the retry", async () => {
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
    const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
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
    const rc2 = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
    let summaries = 0;
    const p2 = createStubProvider(
      (req) => {
        if (!isSummaryRequest(req)) return stubTurn({ text: "done" });
        summaries += 1;
        return summaries === 1 ? stubTurn({ calls: [{ id: "s1", name: "read_file", args: { path: "a.txt" } }] }) : stubTurn({ text: SUMMARY });
      },
      { passBack: "none" },
    );
    await governBeforeTurn(rc2, p2, "loop-1", "loop-1", []);
    const reqs = p2.requests.filter(isSummaryRequest);
    expect(reqs.length).toBe(2);
    expect(Array.isArray(reqs[0]!.body.tools)).toBe(true);
    expect("tools" in reqs[1]!.body).toBe(false);
    const system = (r: CompiledRequest) => String((r.body.messages as { role: string; content?: unknown }[])[0]?.content);
    expect(system(reqs[0]!)).not.toContain("You summarize");
    expect(system(reqs[1]!)).toContain("You summarize");
    const retryMsgs = reqs[1]!.body.messages as { tool_calls?: unknown; role: string; content?: unknown }[];
    expect(retryMsgs.some((m) => m.tool_calls !== undefined || m.role === "tool")).toBe(false);
    expect(retryMsgs.some((m) => String(m.content).includes('CALL read_file {"path":"a.txt"}'))).toBe(true);
    expect(readRun(db, runId).some((e) => e.kind === "governor.compacted")).toBe(true);
    db.close();
  });
});
