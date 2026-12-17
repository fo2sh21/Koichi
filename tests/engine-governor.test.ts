import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import type { GovernorSettings } from "../src/context/governor.ts";
import { measureLive } from "../src/context/compaction.ts";
import { maskTranscript } from "../src/context/mask.ts";
import { COMPACTION_PROVISIONAL } from "../src/graph/engine/compact-run.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
import { pushObservation } from "../src/graph/engine/observations.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn, type StubProvider, type StubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-eng-gov-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  for (let i = 0; i < 40; i++) writeFileSync(join(root, `big${i}.txt`), `${i}`.padEnd(1_500, "x"));
  return { root, stateDir };
}

function loop(tier: "direct" | "auto" = "direct"): GraphManifestSpec {
  return {
    id: "gov-loop",
    version: "1.0.0",
    tier,
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 40, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

const profile = (governor: GovernorSettings): DialectProfile => ({ ...OPENCODE_GO, passBack: "none", governor });
const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\n${s} notes`).join("\n");
type Msg = { role: string; content?: unknown; tool_calls?: unknown[] };
const msgs = (r: CompiledRequest) => r.body.messages as Msg[];
const isSummaryRequest = (r: CompiledRequest) => String(msgs(r).at(-1)?.content ?? "").includes("Stop working on the task");
const read = (turn: number): StubTurn => stubTurn({ text: "reading", calls: [{ name: "read_file", args: { path: `big${turn}.txt` } }] });
const kinds = (db: ReturnType<typeof openLog>, runId: string, kind: string) => readRun(db, runId).filter((e) => e.kind === kind);

describe("engine governor", () => {
  test("level 2 compacts before the next call and the run goes on from the summary", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    let summarized = false;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summarized = true;
        return stubTurn({ text: SUMMARY });
      }
      return summarized ? stubTurn({ text: "done" }) : read(turn);
    });
    const out = await runGraph(db, "gov-l2", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile: profile({ effectiveWindow: 20_000 }) });
    expect(out.status).toBe("succeeded");
    expect(kinds(db, "gov-l2", "governor.level").map((e) => JSON.parse(e.payload).level)).toEqual([2]);
    expect(kinds(db, "gov-l2", "governor.compacted")).toHaveLength(1);
    const si = provider.requests.findIndex(isSummaryRequest);
    const before = provider.requests[si - 1]!;
    const next = provider.requests[si + 1]!;
    const roles = msgs(next).map((m) => m.role);
    expect(roles.slice(0, 2)).toEqual(["system", "user"]);
    expect(String(msgs(next)[2]!.content)).toContain("## Goal");
    expect(String(msgs(next)[2]!.content)).toContain("This summary replaces events");
    expect(roles.slice(3)).toEqual(["assistant", "tool"]);
    expect(provider.requests[si]!.headers?.["x-opencode-session"]).toBe(before.headers?.["x-opencode-session"]);
    expect(next.headers?.["x-opencode-session"]).not.toBe(before.headers?.["x-opencode-session"]);
    expect(verifyProjections(db, "gov-l2").ok).toBe(true);
    db.close();
  });

  test("level 1 sends one reminder and compacts only after a turn with no tool call", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    let reminded = -1;
    let summarized = false;
    const provider = createStubProvider((req, turn) => {
      if (isSummaryRequest(req)) {
        summarized = true;
        return stubTurn({ text: SUMMARY });
      }
      if (summarized) return stubTurn({ text: "done" });
      if (reminded < 0 && msgs(req).some((m) => String(m.content ?? "").includes("models work less reliably"))) reminded = turn;
      if (reminded >= 0 && turn >= reminded + 2) return stubTurn({ text: "step finished", control: { stopReason: "continue" } });
      return read(turn);
    });
    const out = await runGraph(db, "gov-l1", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile: profile({ reminderTokens: 5_000 }) });
    expect(out.status).toBe("succeeded");
    expect(reminded).toBeGreaterThan(0);
    const si = provider.requests.findIndex(isSummaryRequest);
    expect(si).toBe(reminded + 3);
    const reminders = provider.requests[si - 1]!.body.messages as Msg[];
    expect(reminders.filter((m) => String(m.content ?? "").includes("models work less reliably"))).toHaveLength(1);
    expect(kinds(db, "gov-l1", "governor.level").map((e) => JSON.parse(e.payload).level)).toEqual([1]);
    db.close();
  });

  test("a summary that keeps failing pauses the run with context_overflow", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) => (isSummaryRequest(req) ? stubTurn({ text: "no sections" }) : read(turn)));
    const out = await runGraph(db, "gov-fail", loop(), { mode: "build", projectRoot: root, stateDir, provider, profile: profile({ effectiveWindow: 20_000 }) });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("context_overflow");
    expect(kinds(db, "gov-fail", "governor.compaction_failed")).toHaveLength(1);
    db.close();
  });

  test("on the auto tier a failed summary fails the run", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const provider = createStubProvider((req, turn) => (isSummaryRequest(req) ? stubTurn({ text: "no sections" }) : read(turn)));
    const out = await runGraph(db, "gov-auto", loop("auto"), { mode: "build", projectRoot: root, stateDir, provider, profile: profile({ effectiveWindow: 20_000 }) });
    expect(out.status).toBe("failed");
    expect(out.reason).toBe("context_overflow");
    db.close();
  });
});

function setupGovUnit(runId: string, govProfile?: DialectProfile): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-eng-gov-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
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
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, ...(govProfile ? { profile: govProfile } : {}) };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

async function driveGovTurns(rc: RunContext, provider: StubProvider, size: number): Promise<void> {
  for (let t = 0; t < 6; t++) {
    const prompt = t === 0 ? "do the thing" : undefined;
    const sent = await sendModelTurn(rc, provider, "loop-1", prompt, AbortSignal.timeout(30000));
    sent.record({ nodeId: "loop-1", proposalCount: sent.turn.proposals.length, stopReason: sent.turn.stopReason, usageEstimated: false, estimatedCostUsd: sent.turn.estimatedCostUsd ?? 0 }, { actor: "model" });
    const items = [];
    for (const p of sent.turn.proposals) {
      if (p.toolCallId) items.push(...appendToolResult(rc, p.toolCallId, true, "x".repeat(size)));
    }
    noteAppended(rc, items);
  }
}

function scriptedValidGov(): (req: { body: Record<string, unknown> }, turn: number) => StubTurn {
  return (_req, turn) => {
    if (turn < 6) {
      const id = `c${turn + 1}`;
      return stubTurn({ text: `working ${id}`, calls: [{ id, name: "read_file", args: { path: `f${turn + 1}.txt` } }], usage: { inputTokens: 100, outputTokens: 50 } });
    }
    return stubTurn({ text: SUMMARY, usage: { inputTokens: 200, outputTokens: 30, providerCostUsd: 0.002 } });
  };
}

describe("governor observation clearing", () => {
  test("a summarize compaction empties the observation list", async () => {
    const { db, rc } = setupGovUnit("gov-obs-clear", profile({ reminderTokens: 2000 }));
    const provider = createStubProvider(scriptedValidGov());
    await driveGovTurns(rc, provider, 1500);
    pushObservation(rc.observations, { tool: "read_file", ok: true, output: "pre" });
    pushObservation(rc.observations, { tool: "read_file", ok: true, output: "pre2" });
    expect(rc.observations).toHaveLength(2);
    rc.governorFired = 0;
    rc.governorPending = 2;
    const out = await governBeforeTurn(rc, provider, "loop-1", null, []);
    expect(out).toBeNull();
    const steps = kinds(db, "gov-obs-clear", "governor.compacted").map(
      (e) => ((JSON.parse(e.payload) as { steps: { strategy: string }[] }).steps.map((s) => s.strategy)),
    );
    expect(steps).toEqual([["summarize"]]);
    expect(rc.observations).toHaveLength(0);
    pushObservation(rc.observations, { tool: "read_file", ok: true, output: "post" });
    expect(rc.observations).toHaveLength(1);
    db.close();
  });

  test("a mask-only compaction leaves the observation list alone", async () => {
    const probe = setupGovUnit("gov-obs-mask-probe");
    const probeProvider = createStubProvider(scriptedValidGov());
    await driveGovTurns(probe.rc, probeProvider, 3000);
    maskTranscript(probe.db, "gov-obs-mask-probe", { keepTurns: COMPACTION_PROVISIONAL.keepTurns, minChars: COMPACTION_PROVISIONAL.minChars });
    const masked = measureLive(probe.db, "gov-obs-mask-probe", probe.rc.prefix!.bytes);
    probe.db.close();
    const { db, rc } = setupGovUnit("gov-obs-mask", profile({ reminderTokens: masked * 2 }));
    const provider = createStubProvider(scriptedValidGov());
    await driveGovTurns(rc, provider, 3000);
    pushObservation(rc.observations, { tool: "a", ok: true });
    pushObservation(rc.observations, { tool: "b", ok: false, error: "x" });
    rc.governorFired = 0;
    rc.governorPending = 2;
    const out = await governBeforeTurn(rc, provider, "loop-1", null, []);
    expect(out).toBeNull();
    const steps = kinds(db, "gov-obs-mask", "governor.compacted").map(
      (e) => ((JSON.parse(e.payload) as { steps: { strategy: string }[] }).steps.map((s) => s.strategy)),
    );
    expect(steps).toEqual([["mask"]]);
    expect(rc.observations).toHaveLength(2);
    db.close();
  });
});
