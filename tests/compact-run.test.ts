import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetStatus, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { projectedTranscript, rebuildRunProjections, verifyProjections } from "../src/core/projections.ts";
import { loadTranscriptItem, pairToolResults } from "../src/core/transcript.ts";
import { measureLive } from "../src/context/compaction.ts";
import { maskTranscript } from "../src/context/mask.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, noteAppended, ProviderTurnError, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { COMPACTION_PROVISIONAL, compactionTarget, runCompaction } from "../src/graph/engine/compact-run.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn, type StubProvider } from "../src/providers/stub.ts";
import type { CompiledRequest, StreamEvent } from "../src/providers/types.ts";

const dirs: string[] = [];
const dbs: ReturnType<typeof openLog>[] = [];
afterAllCleanup();
function afterAllCleanup(): void {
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
}

function validBody(): string {
  return ["## Goal", "g", "## Done", "d", "## Decisions", "c", "## Files touched", "f", "## Failed attempts", "n", "## Open problems", "o", "## Next", "x"].join("\n");
}

function loop(): GraphManifestSpec {
  return {
    id: "compact-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [{ id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } }, { id: "stop-1", kind: "stop", stopDisposition: "succeeded" }],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function setup(runId: string, profile?: GraphExecutorOptions["profile"]): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-compact-run-"));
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
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, ...(profile ? { profile } : {}) };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

async function driveTurns(rc: RunContext, provider: StubProvider, size: number): Promise<void> {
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

function scriptedValid(): (req: { body: Record<string, unknown> }, turn: number) => ReturnType<typeof stubTurn> {
  return (_req, turn) => {
    if (turn < 6) {
      const id = `c${turn + 1}`;
      return stubTurn({ text: `working ${id}`, calls: [{ id, name: "read_file", args: { path: `f${turn + 1}.txt` } }], usage: { inputTokens: 100, outputTokens: 50 } });
    }
    return stubTurn({ text: validBody(), usage: { inputTokens: 200, outputTokens: 30, providerCostUsd: 0.002 } });
  };
}

function summaryEvents(db: ReturnType<typeof openLog>, runId: string, kind: string): { payload: Record<string, unknown>; seq: number }[] {
  return readRun(db, runId)
    .filter((e) => e.kind === kind)
    .map((e) => ({ payload: JSON.parse(e.payload) as Record<string, unknown>, seq: e.seq }));
}

describe("compact-run", () => {
  test("mask meets the target", async () => {
    const { db, rc } = setup("mask-target");
    const provider = createStubProvider(scriptedValid());
    await driveTurns(rc, provider, 3000);
    const prefixBytes = rc.prefix!.bytes;
    const full = measureLive(db, "mask-target", prefixBytes);
    const probe = setup("mask-probe");
    const probeProvider = createStubProvider(scriptedValid());
    await driveTurns(probe.rc, probeProvider, 3000);
    maskTranscript(probe.db, "mask-probe", { keepTurns: COMPACTION_PROVISIONAL.keepTurns, minChars: COMPACTION_PROVISIONAL.minChars });
    const masked = measureLive(probe.db, "mask-probe", probe.rc.prefix!.bytes);
    expect(masked).toBeLessThan(full);
    const beforeRequests = provider.requests.length;
    const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: masked * 2 }, AbortSignal.timeout(30000));
    expect(out.ok).toBe(true);
    if (!out.ok) throw new Error("unreachable");
    expect(out.result.steps.map((s) => s.strategy)).toEqual(["mask"]);
    expect(provider.requests).toHaveLength(beforeRequests);
    expect(out).not.toHaveProperty("sessionId");
    const compacted = summaryEvents(db, "mask-target", "governor.compacted");
    expect(compacted).toHaveLength(1);
    expect(compacted[0]!.payload).not.toHaveProperty("sessionId");
    expect(verifyProjections(db, "mask-target")).toEqual({ ok: true, diffs: [] });
  });

  test("summary needed", async () => {
    const profile = localProfile("http://localhost", { sessionHeader: "x-test-session" });
    const { db, rc } = setup("summary-needed", profile);
    const provider = createStubProvider(scriptedValid());
    await driveTurns(rc, provider, 1500);
    const oldSession = rc.sessionId;
    expect(oldSession).toBeTruthy();
    const prevReq = provider.requests[provider.requests.length - 1]!;
    const beforeBudget = budgetStatus(db, "summary-needed");
    const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 2000 }, AbortSignal.timeout(30000));
    expect(out.ok).toBe(true);
    if (!out.ok) throw new Error("unreachable");
    expect(out.result.steps.map((s) => s.strategy)).toEqual(["summarize"]);
    expect(provider.requests).toHaveLength(7);
    const summaryReq = provider.requests[6]!;
    expect(summaryReq.headers?.["x-test-session"] as string).toBe(oldSession as string);
    expect(rc.sessionId).toBeTruthy();
    expect(rc.sessionId).not.toBe(oldSession);
    expect(out.sessionId as string).toBe(rc.sessionId as string);
    const msgs = summaryReq.body.messages as unknown[];
    const prevMsgs = prevReq.body.messages as unknown[];
    expect((msgs[msgs.length - 1] as { content: string }).content).toContain("Write a summary of the conversation");
    for (let i = 0; i < msgs.length - 1; i++) expect(canonicalJson(msgs[i])).toBe(canonicalJson((prevMsgs as unknown[])[i]));
    const afterBudget = budgetStatus(db, "summary-needed");
    expect(afterBudget.tokensUsed - beforeBudget.tokensUsed).toBe(230);
    expect(afterBudget.stepsUsed).toBe(beforeBudget.stepsUsed);
    const events = readRun(db, "summary-needed");
    const reqIdx = events.findIndex((e) => e.kind === "model.request" && (e.payload as string).includes('"purpose":"summary"'));
    const respIdx = events.findIndex((e) => e.kind === "model.response" && (e.payload as string).includes('"purpose":"summary"'));
    expect(reqIdx).toBeGreaterThanOrEqual(0);
    expect(respIdx).toBeGreaterThan(reqIdx);
    expect(events.slice(reqIdx + 1, respIdx).some((e) => e.kind === "transcript.append")).toBe(false);
    expect(summaryEvents(db, "summary-needed", "model.request").filter((e) => e.payload.purpose === "summary")).toHaveLength(1);
    expect(summaryEvents(db, "summary-needed", "model.response").filter((e) => e.payload.purpose === "summary")).toHaveLength(1);
    const { liveRows } = await import("../src/context/mask.ts");
    const items = liveRows(db, "summary-needed").map((r) => r.item);
    expect(items).toHaveLength(4);
    expect(items[0]).toEqual({ kind: "user_text", text: "do the thing" });
    expect(items[1]!.kind).toBe("summary");
    const text = (items[1] as { kind: "summary"; text: string }).text;
    const m = text.match(/\(This summary replaces events (\d+)–(\d+) of the run log\.\)$/);
    expect(m).toBeTruthy();
    const rewrites = readRun(db, "summary-needed").filter((e) => e.kind === "transcript.rewrite");
    const comp = rewrites.map((e) => JSON.parse(e.payload) as { kind: string; reason: string }).find((p) => p.kind === "compaction")!;
    expect(comp.reason).toBe(`summarized events ${m![1]}–${m![2]}`);
    expect(items[2]!.kind).toBe("assistant");
    expect(items[3]!.kind).toBe("tool_result");
    expect(pairToolResults(items).synthesized).toEqual([]);
    expect(pairToolResults(items).droppedOrphans).toBe(0);
    const compacted = summaryEvents(db, "summary-needed", "governor.compacted");
    expect(compacted).toHaveLength(1);
    expect(compacted[0]!.payload.sessionId).toBe(rc.sessionId);
    expect(verifyProjections(db, "summary-needed")).toEqual({ ok: true, diffs: [] });
    const before = liveRows(db, "summary-needed").map((r) => r.item);
    rebuildRunProjections(db, "summary-needed");
    expect(liveRows(db, "summary-needed").map((r) => r.item)).toEqual(before);
    const live = projectedTranscript(db, "summary-needed").filter((r) => r.superseded_by === null);
    expect(live.map((r) => loadTranscriptItem(db, r.blob_ref))).toEqual(before);
  });

  test("every summary attempt invalid", async () => {
    const profile = localProfile("http://localhost", { sessionHeader: "x-test-session" });
    const { db, rc } = setup("summary-fail", profile);
    const provider = createStubProvider(((req: CompiledRequest, turn: number) => {
      if (turn < 6) {
        const id = `c${turn + 1}`;
        return stubTurn({ text: `working ${id}`, calls: [{ id, name: "read_file", args: { path: `f${turn + 1}.txt` } }], usage: { inputTokens: 100, outputTokens: 50 } });
      }
      return stubTurn({ text: "not a summary" });
    }) as (req: CompiledRequest, turn: number) => StreamEvent[]);
    await driveTurns(rc, provider, 3000);
    const oldSession = rc.sessionId;
    const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 1000 }, AbortSignal.timeout(30000));
    expect(out.ok).toBe(false);
    if (out.ok) throw new Error("unreachable");
    expect(out.reason).toBe("summary_failed");
    expect(out.attempts).toHaveLength(3);
    expect(provider.requests).toHaveLength(9);
    const failed = summaryEvents(db, "summary-fail", "governor.compaction_failed");
    expect(failed).toHaveLength(1);
    const compacted = summaryEvents(db, "summary-fail", "governor.compacted");
    expect(compacted).toHaveLength(1);
    const steps = compacted[0]!.payload.steps as { strategy: string }[];
    expect(steps.map((s) => s.strategy)).toEqual(["mask"]);
    const kinds = readRun(db, "summary-fail").filter((e) => e.kind === "transcript.rewrite").map((e) => (JSON.parse(e.payload) as { kind: string }).kind);
    expect(kinds).toContain("mask");
    expect(kinds).not.toContain("compaction");
    expect(rc.sessionId).toBe(oldSession);
    expect(rc.transcript).toBeNull();
  });

  test("non-fatal error retries without logging", async () => {
    const { db, rc } = setup("retry-nofatal");
    const provider = createStubProvider(((req: CompiledRequest, turn: number) => {
      if (turn < 6) {
        const id = `c${turn + 1}`;
        return stubTurn({ text: `working ${id}`, calls: [{ id, name: "read_file", args: { path: `f${turn + 1}.txt` } }], usage: { inputTokens: 100, outputTokens: 50 } });
      }
      if (turn === 6) return [{ type: "error", kind: "rate_limited", message: "busy", fallbackEligible: false, attempts: 1 }] as StreamEvent[];
      return stubTurn({ text: validBody(), usage: { inputTokens: 200, outputTokens: 30 } });
    }) as (req: CompiledRequest, turn: number) => StreamEvent[]);
    await driveTurns(rc, provider, 1500);
    const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 1000 }, AbortSignal.timeout(30000));
    expect(out.ok).toBe(true);
    expect(provider.requests).toHaveLength(8);
    expect(summaryEvents(db, "retry-nofatal", "model.request").filter((e) => e.payload.purpose === "summary")).toHaveLength(1);
  });

  test("fatal error throws", async () => {
    const { db, rc } = setup("fatal-auth");
    const provider = createStubProvider(((req: CompiledRequest, turn: number) => {
      if (turn < 6) {
        const id = `c${turn + 1}`;
        return stubTurn({ text: `working ${id}`, calls: [{ id, name: "read_file", args: { path: `f${turn + 1}.txt` } }], usage: { inputTokens: 100, outputTokens: 50 } });
      }
      return [{ type: "error", kind: "auth", message: "bad key", fallbackEligible: false, attempts: 1 }] as StreamEvent[];
    }) as (req: CompiledRequest, turn: number) => StreamEvent[]);
    await driveTurns(rc, provider, 1500);
    let seen: unknown;
    try {
      await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 1000 }, AbortSignal.timeout(30000));
    } catch (e) {
      seen = e;
    }
    expect(seen).toBeInstanceOf(ProviderTurnError);
    expect(provider.requests).toHaveLength(7);
    expect(summaryEvents(db, "fatal-auth", "governor.compaction_failed")).toHaveLength(0);
    expect(summaryEvents(db, "fatal-auth", "governor.compacted")).toHaveLength(0);
  });

  test("compactionTarget", () => {
    expect(compactionTarget({ reminderTokens: 1000 })).toBe(500);
    expect(compactionTarget({ reminderTokens: 1000, soonTokens: 400 })).toBe(200);
  });
});
