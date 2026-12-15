import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { checkGovernor, governorTokens } from "../src/graph/engine/governor-check.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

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

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const FAKE_VAL = ["sk", "ant", "x".repeat(20)].join("-");

function makeScratch(prefix: string, aContent: string) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), aContent);
  return { root, stateDir };
}

const baseLoopManifest: GraphManifestSpec = {
  id: "repro-scrub-resume",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

describe("rt2: scrub_removal clears rc.usageMark so live and resumed runs agree", () => {
  test("a run that logs scrub_removal compiles the exact same next request whether it continues live or resumes from the log", async () => {
    const { root, stateDir } = makeScratch("lma-r2-a3-", "hello");
    const profile: DialectProfile = {
      ...ANTHROPIC,
      instructionFiles: "off",
      governor: { reminderTokens: 5_000 },
    };
    const desugared = desugarManifest(baseLoopManifest, { registry: defaultRegistry(), projectRoot: root });
    const makePersisted = (runId: string): PersistedGraphState => ({
      runId,
      manifest: baseLoopManifest,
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
    });
    const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, profile };

    const turns = [
      [
        { type: "reasoning" as const, field: "thinking" as const, delta: `val ${FAKE_VAL}`, block: 0, signature: "sig0" },
        { type: "tool_call" as const, index: 1, id: "c0", name: "read_file", args: { path: "a.txt" } },
        { type: "usage" as const, usage: { inputTokens: 6_000, outputTokens: 100 } },
        { type: "finish" as const, reason: "tool_calls" as const },
      ],
      [
        { type: "text" as const, delta: "done", block: 0 },
        { type: "finish" as const, reason: "stop" as const },
      ],
    ];

    const dbLive = openLog(":memory:");
    dbs.push(dbLive);
    startRun(dbLive, "run-1");
    const rcLive = new RunContext(dbLive, desugared, makePersisted("run-1"), opts, {}, new Set(), Date.now());
    const liveProvider = createStubProvider(turns, { wire: "anthropic", passBack: "omit-as-run" });
    checkGovernor(rcLive);
    const t0Live = await sendModelTurn(rcLive, liveProvider, "loop-1", "go", AbortSignal.timeout(10_000));
    t0Live.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t0Live.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rcLive, appendToolResult(rcLive, "c0", true, "hello"));
    checkGovernor(rcLive);
    await sendModelTurn(rcLive, liveProvider, "loop-1", undefined, AbortSignal.timeout(10_000));

    const dbResumed = openLog(":memory:");
    dbs.push(dbResumed);
    startRun(dbResumed, "run-1");
    const rcInitial = new RunContext(dbResumed, desugared, makePersisted("run-1"), opts, {}, new Set(), Date.now());
    const initialProvider = createStubProvider(turns, { wire: "anthropic", passBack: "omit-as-run" });
    checkGovernor(rcInitial);
    const t0Initial = await sendModelTurn(rcInitial, initialProvider, "loop-1", "go", AbortSignal.timeout(10_000));
    t0Initial.record({ nodeId: "loop-1", proposalCount: 1, stopReason: t0Initial.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rcInitial, appendToolResult(rcInitial, "c0", true, "hello"));

    const rcResumed = new RunContext(dbResumed, desugared, makePersisted("run-1"), opts, {}, new Set(), Date.now());
    const resumedProvider = createStubProvider([turns[1]!], { wire: "anthropic", passBack: "omit-as-run" });
    checkGovernor(rcResumed);
    await sendModelTurn(rcResumed, resumedProvider, "loop-1", undefined, AbortSignal.timeout(10_000));

    expect(canonicalJson(resumedProvider.requests[0]!.body)).toBe(canonicalJson(liveProvider.requests[1]!.body));
  });

  test("in-memory governorTokens after scrub_removal matches resumed governorTokens from the same event log", async () => {
    const { root, stateDir } = makeScratch("lma-r2d-scrub-tokens-", "x".repeat(7_000));
    const db = openLog(":memory:");
    dbs.push(db);
    const profile: DialectProfile = { ...ANTHROPIC, instructionFiles: "off" };
    const desugared = desugarManifest(baseLoopManifest, { registry: defaultRegistry(), projectRoot: root });
    const persisted: PersistedGraphState = {
      v: 2,
      runId: "r-mark",
      manifest: baseLoopManifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: {
        currentNodeId: "loop-1",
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
    db.exec("INSERT INTO runs (id, status) VALUES ('r-mark', 'running'); INSERT INTO budgets (run_id) VALUES ('r-mark');");
    const rc = new RunContext(db, desugared, persisted, { mode: "build", projectRoot: root, stateDir, profile }, {}, new Set(), 0);
    const provider = createStubProvider(
      [
        [
          { type: "reasoning", field: "thinking", delta: `leaked ${FAKE_VAL}`, block: 0, signature: "sig-0" },
          { type: "tool_call", index: 1, id: "c0", name: "read_file", args: { path: "a.txt" } },
          { type: "usage", usage: { inputTokens: 8_000, outputTokens: 2_000 } },
          { type: "finish", reason: "tool_calls", rawReason: "tool_use" },
        ],
      ],
      { wire: "anthropic", passBack: "omit-as-run" },
    );

    const sent = await sendModelTurn(rc, provider, "loop-1", "inspect", AbortSignal.timeout(5_000));
    sent.record(
      { nodeId: "loop-1", proposalCount: 1, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 },
      { actor: "model", tokensIn: 8_000, tokensOut: 2_000, costUsd: 0 },
    );
    noteAppended(rc, appendToolResult(rc, "c0", true, "alpha"));

    const liveTokens = governorTokens(rc);
    const resumedRc = new RunContext(db, desugared, persisted, { mode: "build", projectRoot: root, stateDir, profile }, {}, new Set(), 0);
    const resumedTokens = governorTokens(resumedRc);

    expect(liveTokens).toBe(resumedTokens);
  });

  test("pausing and resuming after scrub_removal compiles the same next request as continuing without pause", async () => {
    const { root, stateDir } = makeScratch("lma-r2d-scrub-pause-", "x".repeat(14_000));
    const profile: DialectProfile = {
      ...ANTHROPIC,
      instructionFiles: "off",
      governor: { effectiveWindow: 20_000 },
    };

    const makeManifest = (allowedTools: string[]): GraphManifestSpec => ({
      id: "scrub-resume-parity",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      planEnvelope: { allowedTools, maxEffectClass: "read", allowOutsideRoot: false },
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    });

    const makeProvider = (reqs: CompiledRequest[]) => {
      let turn = 0;
      return createStubProvider(
        (req) => {
          reqs.push(req);
          const msgs = req.body.messages as { role: string; content: { type: string; text?: string }[] }[];
          const lastText = msgs.at(-1)?.content.map((b) => b.text ?? "").join("") ?? "";
          if (lastText.includes("Stop working on the task")) {
            return stubTurn({ text: SUMMARY, usage: { inputTokens: 200, outputTokens: 40 } });
          }
          turn++;
          if (turn === 1) {
            return [
              { type: "reasoning", field: "thinking", delta: `val ${FAKE_VAL}`, block: 0, signature: "sig-1" },
              { type: "tool_call", index: 1, id: "c1", name: "read_file", args: { path: "a.txt" } },
              { type: "usage", usage: { inputTokens: 4_600, outputTokens: 600 } },
              { type: "finish", reason: "tool_calls", rawReason: "tool_use" },
            ];
          }
          return [
            { type: "text", delta: "done", block: 0 },
            { type: "usage", usage: { inputTokens: 400, outputTokens: 20 } },
            { type: "finish", reason: "stop", rawReason: "end_turn" },
          ];
        },
        { wire: "anthropic", passBack: "omit-as-run" },
      );
    };

    const dbUnpaused = openLog(":memory:");
    dbs.push(dbUnpaused);
    const unpausedReqs: CompiledRequest[] = [];
    const outUnpaused = await runGraph(dbUnpaused, "unpaused", makeManifest(["read_file"]), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: makeProvider(unpausedReqs),
      profile,
    });
    expect(outUnpaused.status).toBe("succeeded");

    const dbPaused = openLog(":memory:");
    dbs.push(dbPaused);
    const pausedReqs: CompiledRequest[] = [];
    const provPaused = makeProvider(pausedReqs);
    const outPaused = await runGraph(dbPaused, "paused", makeManifest([]), {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider: provPaused,
      profile,
    });
    expect(outPaused.status).toBe("paused");
    expect(outPaused.pauseReason).toBe("awaiting-amendment");

    const outResumed = await resumeGraph(dbPaused, "paused", {
      mode: "build",
      projectRoot: root,
      stateDir,
      approveAmendment: true,
      humanApprovalId: "app-1",
      provider: provPaused,
      profile,
    });
    expect(outResumed.status).toBe("succeeded");

    const unpausedCompactions = readRun(dbUnpaused, "unpaused").filter((e) => e.kind === "governor.compacted").length;
    const pausedCompactions = readRun(dbPaused, "paused").filter((e) => e.kind === "governor.compacted").length;
    expect(unpausedCompactions).toBe(pausedCompactions);
    expect(canonicalJson(unpausedReqs.at(-1)?.body.messages)).toBe(canonicalJson(pausedReqs.at(-1)?.body.messages));
  });
});
