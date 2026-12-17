import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAppendOnly } from "../src/context/append-only.ts";
import { compile, compilePrefix } from "../src/context/compiler.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { rewriteTranscript, type TranscriptItem } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { appendToolResult, compileRunRequest, noteAppended, runTranscript, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, DEEPSEEK, localProfile, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn, type StubProvider } from "../src/providers/stub.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { makeAnthropicProvider, SUMMARY_TEXT } from "./anthropic/helpers.ts";
import { createAnthropicMockServer } from "./anthropic/mock-server.ts";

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

type AnthMsg = { role: string; content: { type: string; [k: string]: unknown }[] };
type OaiMsg = { role: string; content?: string; reasoning_content?: string; tool_calls?: { id: string }[] };

function loopManifest(): GraphManifestSpec {
  return {
    id: "strip-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function makeRc(db: ReturnType<typeof openLog>, runId: string, root: string, stateDir: string, profile: DialectProfile): RunContext {
  const spec = loopManifest();
  const desugared = desugarManifest(spec, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    runId,
    manifest: spec,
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
  return new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
}

function setup(runId: string, profile: DialectProfile) {
  const base = mkdtempSync(join(tmpdir(), "lma-strip-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  dbs.push(db);
  startRun(db, runId);
  return { db, root, stateDir, rc: makeRc(db, runId, root, stateDir, profile) };
}

async function driveOneTurn(rc: RunContext, provider: Parameters<typeof sendModelTurn>[1], prompt?: string): Promise<void> {
  const sent = await sendModelTurn(rc, provider, "loop-1", prompt, AbortSignal.timeout(30_000));
  sent.record(
    {
      nodeId: "loop-1",
      proposalCount: sent.turn.proposals.length,
      stopReason: sent.turn.stopReason,
      usageEstimated: false,
      estimatedCostUsd: sent.turn.estimatedCostUsd ?? 0,
    },
    { actor: "model" },
  );
  const items = [];
  for (const p of sent.turn.proposals) {
    if (p.toolCallId) items.push(...appendToolResult(rc, p.toolCallId, true, `result for ${p.toolCallId}`));
  }
  noteAppended(rc, items);
}

describe("compileAnthropic stripThinkingBefore", () => {
  const profile: DialectProfile = { ...ANTHROPIC, instructionFiles: "off" };
  const prefix = compilePrefix(defaultRegistry());

  const assistantItem = (text: string, id: string, sig: string): TranscriptItem => ({
    kind: "assistant",
    text,
    reasoning: [
      { field: "thinking", text: `think-${id}`, opaque: { signature: sig } },
      { field: "redacted_thinking", text: "", opaque: { redactedData: `red-${id}` } },
    ],
    toolCalls: [{ id, idGenerated: false, name: "read_file", args: { path: `${id}.txt` } }],
    order: ["thinking", "thinking", "text", "tool_use"],
  });

  test("strips only the first N input items by object identity through pairToolResults", () => {
    const u0: TranscriptItem = { kind: "user_text", text: "go" };
    const orphan: TranscriptItem = { kind: "tool_result", toolCallId: "orphan", ok: true, content: "drop" };
    const a0 = assistantItem("step 0", "c0", "sig0");
    const a1 = assistantItem("step 1", "c1", "sig1");
    const tr1: TranscriptItem = { kind: "tool_result", toolCallId: "c1", ok: true, content: "r1" };
    const transcript = [u0, orphan, a0, a1, tr1];

    const baseline = compile(prefix, transcript, { passBack: "omit-as-run", profile });
    const zero = compile(prefix, transcript, { passBack: "omit-as-run", profile, stripThinkingBefore: 0 });
    expect(canonicalJson(zero.body)).toBe(canonicalJson(baseline.body));

    const stripped = compile(prefix, transcript, { passBack: "omit-as-run", profile, stripThinkingBefore: 3 });
    const msgs = stripped.body.messages as AnthMsg[];
    expect(msgs[1]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msgs[3]!.content.map((b) => b.type)).toEqual(["thinking", "redacted_thinking", "text", "tool_use"]);
  });

  test("combines stripThinkingBefore with dropped-secret rule", () => {
    const u0: TranscriptItem = { kind: "user_text", text: "go" };
    const a0 = assistantItem("s0", "c0", "sig0");
    const tr0: TranscriptItem = { kind: "tool_result", toolCallId: "c0", ok: true, content: "r0" };
    const a1Dropped: TranscriptItem = {
      kind: "assistant",
      text: "s1",
      reasoning: [{ field: "thinking", text: "", dropped: "secret" }],
      toolCalls: [{ id: "c1", idGenerated: false, name: "read_file", args: { path: "1.txt" } }],
      order: ["thinking", "text", "tool_use"],
    };
    const tr1: TranscriptItem = { kind: "tool_result", toolCallId: "c1", ok: true, content: "r1" };
    const a2 = assistantItem("s2", "c2", "sig2");
    const tr2: TranscriptItem = { kind: "tool_result", toolCallId: "c2", ok: true, content: "r2" };
    const a3 = assistantItem("s3", "c3", "sig3");

    const transcript = [u0, a0, tr0, a1Dropped, tr1, a2, tr2, a3];
    const reqDroppedLater = compile(prefix, transcript, { passBack: "omit-as-run", profile, stripThinkingBefore: 2 });
    const msgsA = reqDroppedLater.body.messages as AnthMsg[];
    expect(msgsA[1]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msgsA[3]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msgsA[5]!.content.map((b) => b.type)).toEqual(["thinking", "redacted_thinking", "text", "tool_use"]);

    const reqNLater = compile(prefix, transcript, { passBack: "omit-as-run", profile, stripThinkingBefore: 6 });
    const msgsB = reqNLater.body.messages as AnthMsg[];
    expect(msgsB[1]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msgsB[3]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msgsB[5]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(msgsB[7]!.content.map((b) => b.type)).toEqual(["thinking", "redacted_thinking", "text", "tool_use"]);
  });
});

describe("engine reasoning strip on non-compaction rewrite", () => {
  test("Anthropic strips pre-rewrite turns, keeps post-rewrite thinking, passes mock server, resume, compaction summary, and checkAppendOnly", async () => {
    const profile: DialectProfile = { ...ANTHROPIC, instructionFiles: "off" };
    const { db, root, stateDir, rc } = setup("anth-strip", profile);

    const mock = createAnthropicMockServer((_body, _reqIdx, info) => {
      if (info.isSummary) {
        return { blocks: [{ type: "thinking", thinking: "sum thought" }, { type: "text", text: SUMMARY_TEXT }] };
      }
      const n = mock.acceptedBodies.filter((_, idx) => !mock.requests[idx]?.isSummary).length;
      if (n === 0) {
        return {
          blocks: [
            { type: "thinking", thinking: "t0" },
            { type: "redacted_thinking", data: "red0" },
            { type: "text", text: "step 0" },
            { type: "tool_use", id: "toolu_0", name: "read_file", input: { path: "a.txt" } },
          ],
        };
      }
      if (n === 1) {
        return {
          blocks: [
            { type: "thinking", thinking: "t1" },
            { type: "text", text: "step 1" },
            { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "b.txt" } },
          ],
        };
      }
      if (n === 2) {
        return {
          blocks: [
            { type: "thinking", thinking: "t2 after rewrite" },
            { type: "text", text: "step 2" },
            { type: "tool_use", id: "toolu_2", name: "read_file", input: { path: "c.txt" } },
          ],
        };
      }
      return { blocks: [{ type: "thinking", thinking: "t3" }, { type: "text", text: "done" }] };
    });

    const provider = makeAnthropicProvider(mock, profile);
    await driveOneTurn(rc, provider, "inspect workspace");
    await driveOneTurn(rc, provider);

    const preMsgs = mock.acceptedBodies[1]!.messages as AnthMsg[];
    expect(preMsgs[1]!.content.map((b) => b.type)).toEqual(["thinking", "redacted_thinking", "text", "tool_use"]);
    expect(typeof preMsgs[1]!.content[0]!.signature).toBe("string");

    const liveBefore = projectedTranscript(db, "anth-strip").filter((r) => r.superseded_by === null);
    const lastRow = liveBefore[liveBefore.length - 1]!;
    rewriteTranscript(db, "anth-strip", {
      kind: "supersede",
      reason: "replace last tool result",
      supersedes: [{ seq: lastRow.seq, idx: lastRow.idx }],
      entries: [{ source: "harness", item: { kind: "tool_result", toolCallId: "toolu_1", ok: true, content: "superseded result" } }],
    });

    const resumed = makeRc(db, "anth-strip", root, stateDir, profile);
    await driveOneTurn(resumed, provider);
    expect(resumed.stripThinkingBefore).toBe(4);

    const postMsgs = mock.acceptedBodies[2]!.messages as AnthMsg[];
    expect(postMsgs[1]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(postMsgs[3]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(postMsgs[4]!.content[0]).toEqual({ type: "tool_result", tool_use_id: "toolu_1", content: "superseded result" });

    const recompiled = makeRc(db, "anth-strip", root, stateDir, profile);
    const freshItems = runTranscript(recompiled);
    expect(recompiled.stripThinkingBefore).toBe(4);
    const compiledTurn3 = compileRunRequest(recompiled, provider, freshItems);
    await driveOneTurn(resumed, provider);
    expect(canonicalJson(compiledTurn3.body)).toBe(canonicalJson(mock.acceptedBodies[3]!));

    const afterMsgs = mock.acceptedBodies[3]!.messages as AnthMsg[];
    expect(afterMsgs[1]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(afterMsgs[3]!.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    expect(afterMsgs[5]!.content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use"]);
    expect(typeof afterMsgs[5]!.content[0]!.signature).toBe("string");

    const comp = await runCompaction(resumed, provider, "loop-1", 2, { reminderTokens: 50 }, AbortSignal.timeout(30_000));
    expect(comp.ok).toBe(true);
    expect(resumed.stripThinkingBefore).toBeNull();
    runTranscript(resumed);
    expect(resumed.stripThinkingBefore).toBe(0);

    expect(mock.requests.every((r) => r.status === 200)).toBe(true);
    expect(checkAppendOnly(mock.acceptedBodies[0]!, mock.acceptedBodies[1]!)).toEqual({ ok: true });
    expect(checkAppendOnly(mock.acceptedBodies[1]!, mock.acceptedBodies[2]!)).toEqual({ ok: false, reason: "message", index: 1 });
    expect(mock.checkAllAppendOnly(2, mock.acceptedBodies.length)).toEqual({ ok: true });
    expect(mock.isMessagesBytePrefix(2, 3)).toBe(true);
  });

  test("compaction and fold rewrites give N = 0, and non-compaction followed by compaction resets N = 0", async () => {
    const profile: DialectProfile = { ...ANTHROPIC, instructionFiles: "off" };
    for (const kind of ["compaction", "fold"] as const) {
      const runId = `kind-${kind}`;
      const { db, root, stateDir, rc } = setup(runId, profile);
      const mock = createAnthropicMockServer([
        { blocks: [{ type: "thinking", thinking: "t0" }, { type: "tool_use", id: "c0", name: "read_file", input: { path: "a" } }] },
      ]);
      await driveOneTurn(rc, makeAnthropicProvider(mock, profile), "go");
      const rows = projectedTranscript(db, runId).filter((r) => r.superseded_by === null);
      rewriteTranscript(db, runId, {
        kind,
        reason: `${kind} rewrite`,
        supersedes: rows.slice(1).map((r) => ({ seq: r.seq, idx: r.idx })),
        entries: [{ source: "harness", item: { kind: "summary", text: "sum" } }],
      });
      const fresh = makeRc(db, runId, root, stateDir, profile);
      runTranscript(fresh);
      expect(fresh.stripThinkingBefore).toBe(0);
    }

    const { db, root, stateDir, rc } = setup("mask-then-compact", profile);
    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "t0" }, { type: "tool_use", id: "c0", name: "read_file", input: { path: "a" } }] },
    ]);
    await driveOneTurn(rc, makeAnthropicProvider(mock, profile), "go");
    const rows1 = projectedTranscript(db, "mask-then-compact").filter((r) => r.superseded_by === null);
    rewriteTranscript(db, "mask-then-compact", {
      kind: "mask",
      reason: "mask output",
      supersedes: [{ seq: rows1[2]!.seq, idx: rows1[2]!.idx }],
      entries: [{ source: "harness", item: { kind: "tool_result", toolCallId: "c0", ok: true, content: "masked" } }],
    });
    const afterMask = makeRc(db, "mask-then-compact", root, stateDir, profile);
    runTranscript(afterMask);
    expect(afterMask.stripThinkingBefore).toBe(2);

    const rows2 = projectedTranscript(db, "mask-then-compact").filter((r) => r.superseded_by === null);
    rewriteTranscript(db, "mask-then-compact", {
      kind: "compaction",
      reason: "compact all",
      supersedes: rows2.slice(1).map((r) => ({ seq: r.seq, idx: r.idx })),
      entries: [{ source: "harness", item: { kind: "summary", text: "compacted" } }],
    });
    const afterCompact = makeRc(db, "mask-then-compact", root, stateDir, profile);
    runTranscript(afterCompact);
    expect(afterCompact.stripThinkingBefore).toBe(0);
  });

  test("DeepSeek keeps reasoning_content across non-compaction rewrite, and passBack none is unchanged", async () => {
    const runWith = async (runId: string, profile: DialectProfile) => {
      const { db, root, stateDir, rc } = setup(runId, profile);
      const provider: StubProvider = createStubProvider(
        [
          stubTurn({ text: "s0", reasoning: { field: "reasoning_content", text: "r0" }, calls: [{ id: "d0", name: "read_file", args: { path: "a" } }] }),
          stubTurn({ text: "s1", reasoning: { field: "reasoning_content", text: "r1" }, calls: [{ id: "d1", name: "read_file", args: { path: "b" } }] }),
          stubTurn({ text: "s2", reasoning: { field: "reasoning_content", text: "r2" }, calls: [{ id: "d2", name: "read_file", args: { path: "c" } }] }),
          stubTurn({ text: "done" }),
        ],
        { passBack: profile.passBack },
      );

      await driveOneTurn(rc, provider, "go");
      await driveOneTurn(rc, provider);

      const rows = projectedTranscript(db, runId).filter((r) => r.superseded_by === null);
      const last = rows[rows.length - 1]!;
      rewriteTranscript(db, runId, {
        kind: "mask",
        reason: "mask d1",
        supersedes: [{ seq: last.seq, idx: last.idx }],
        entries: [{ source: "harness", item: { kind: "tool_result", toolCallId: "d1", ok: true, content: "masked" } }],
      });

      const resumed = makeRc(db, runId, root, stateDir, profile);
      await driveOneTurn(resumed, provider);
      await driveOneTurn(resumed, provider);
      return provider.requests.map((r) => r.body.messages as OaiMsg[]);
    };

    const dsMsgs = await runWith("ds-strip", DEEPSEEK);
    const dsLastAssistants = dsMsgs[3]!.filter((m) => m.role === "assistant");
    expect(dsLastAssistants.map((m) => m.reasoning_content)).toEqual(["r0", "r1", "r2"]);

    const noneProfile = localProfile("http://localhost", { passBack: "none", instructionFiles: "off" });
    const noneMsgs = await runWith("none-strip", noneProfile);
    const noneLastAssistants = noneMsgs[3]!.filter((m) => m.role === "assistant");
    expect(noneLastAssistants.map((m) => m.reasoning_content)).toEqual([undefined, undefined, undefined]);
  });
});
