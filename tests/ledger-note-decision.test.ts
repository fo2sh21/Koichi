import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { LEDGER_HEADING } from "../src/context/ledger/ledger.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { noteDecisionTool } from "../src/tools/note-decision.ts";
import { isSummaryRequest, SUMMARY } from "./ledger-helper.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const QUOTE = "15 minutes, single use, not 24h";
const SENTENCE = `Change of plan for reset tokens: make them ${QUOTE}.`;
const PROMPT = `${SENTENCE} SPEC.md is older than this.`;

function withDb(fn: (db: ReturnType<typeof openLog>) => void): void {
  const db = openLog(":memory:");
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function userMessage(db: ReturnType<typeof openLog>, runId: string, text: string): number {
  return appendTranscript(db, runId, [{ source: "user", item: { kind: "user_text", text } }]).event.seq;
}

describe("note_decision quote check", () => {
  test("records a verbatim user quote at its seq", () => {
    withDb((db) => {
      startRun(db, "r");
      const seq = userMessage(db, "r", PROMPT);
      const ctx = { projectRoot: ".", runId: "r", log: db };
      expect(noteDecisionTool.run({ quote: QUOTE, topic: "reset tokens", userMessageSeq: seq }, ctx)).toMatchObject({ recorded: true, id: "c1", seq });
      expect(noteDecisionTool.run({ quote: QUOTE, topic: "reset tokens" }, ctx)).toMatchObject({ recorded: true, alreadyPinned: true });
      expect(readLedger(db, { runId: "r" }).active[0]).toMatchObject({ kind: "decision", source: "note_decision", text: SENTENCE, topic: "reset tokens" });
    });
  });

  test("refuses a wrong seq, a paraphrase, and text only seen in tool output or a summary", () => {
    withDb((db) => {
      startRun(db, "r");
      const seq = userMessage(db, "r", PROMPT);
      appendTranscript(db, "r", [{ source: "tool", item: { kind: "tool_result", toolCallId: "t1", ok: true, content: "tokens must last 24 hours forever" } }]);
      appendTranscript(db, "r", [{ source: "harness", item: { kind: "summary", text: "the user wants tokens to last 24 hours forever" } }]);
      const other = userMessage(db, "r", "Now run the tests please.");
      const ctx = { projectRoot: ".", runId: "r", log: db };
      const wrongSeq = noteDecisionTool.run({ quote: QUOTE, topic: "t", userMessageSeq: other }, ctx) as { recorded: boolean; userMessages: string[] };
      expect(wrongSeq.recorded).toBe(false);
      expect(wrongSeq.userMessages.map((m) => m.split(":")[0])).toEqual([`#${seq}`, `#${other}`]);
      expect(noteDecisionTool.run({ quote: QUOTE, topic: "t", userMessageSeq: seq + 1 }, ctx)).toMatchObject({ recorded: false });
      expect(noteDecisionTool.run({ quote: "tokens last fifteen minutes", topic: "t" }, ctx)).toMatchObject({ recorded: false });
      expect(noteDecisionTool.run({ quote: "last 24 hours forever", topic: "t" }, ctx)).toMatchObject({ recorded: false });
      expect(readLedger(db, { runId: "r" }).active).toEqual([]);
    });
  });

  test("a fragment pins its whole sentence so a negation can't be dropped", () => {
    withDb((db) => {
      startRun(db, "r");
      const seq = userMessage(db, "r", "Thanks.\nDo not use 24h tokens. Keep the rest.");
      const ctx = { projectRoot: ".", runId: "r", log: db };
      expect(noteDecisionTool.run({ quote: "use 24h", topic: "tokens" }, ctx)).toMatchObject({ recorded: true, seq });
      expect(readLedger(db, { runId: "r" }).active[0]!.text).toBe("Do not use 24h tokens.");
    });
  });

  test("on by default, off with codeGraph.ledger false", () => {
    const warnings: string[] = [];
    const off = codeGraphRegistry(effectiveCodeGraph(parseCodeGraph("cfg", { ledger: false }, warnings), undefined));
    expect(off.tools.has("note_decision")).toBe(false);
    const on = codeGraphRegistry(effectiveCodeGraph(undefined, undefined));
    expect(warnings).toEqual([]);
    expect(on.tools.has("note_decision")).toBe(true);
    expect([...on.tools.keys()].filter((k) => k !== "note_decision")).toEqual([...off.tools.keys()]);
  });
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "ledger-e2e-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const manifest = (prompt: string): GraphManifestSpec => ({
  id: "ledger-e2e",
  version: "1.0.0",
  tier: "direct",
  planEnvelope: { allowedTools: ["note_decision"], maxEffectClass: "read", allowOutsideRoot: false },
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt, maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

describe("a correction survives compaction", () => {
  test("captured by note_decision, then a forced compaction, then the next request still quotes it", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const codeGraph = effectiveCodeGraph({ ledger: true }, undefined);
    const registry = codeGraphRegistry(codeGraph);
    const base = { mode: "build" as const, projectRoot: root, stateDir, registry, codeGraph, approvePlan: true };
    const profile = (effectiveWindow: number) => ({ ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const, governor: { effectiveWindow } });

    const first = createStubProvider((_req, turn) =>
      turn === 0
        ? stubTurn({ calls: [{ id: "n1", name: "note_decision", args: { quote: QUOTE, topic: "reset tokens" } }] })
        : stubTurn({ text: `Noted. ${"Long design discussion of the token store. ".repeat(250)}` }),
    );
    const one = await runGraph(db, "turn-1", manifest(PROMPT), { ...base, provider: first, profile: profile(1_000_000) });
    expect(one.status).not.toBe("failed");
    expect(readLedger(db, { runId: "turn-1" }).active.map((e) => e.text)).toEqual([SENTENCE]);

    const requests: CompiledRequest[] = [];
    const second = createStubProvider((req) => {
      requests.push(req);
      return stubTurn({ text: isSummaryRequest(req) ? SUMMARY : "done" });
    });
    await runGraph(db, "turn-2", manifest("Implement SPEC.md."), {
      ...base,
      provider: second,
      profile: profile(12_000),
      handover: { fromRunId: "turn-1" },
      forceCompaction: true,
    });
    expect(readRun(db, "turn-2").some((e) => e.kind === "governor.compacted")).toBe(true);
    const next = requests.find((r) => !isSummaryRequest(r))!;
    const msgs = (next.body.messages as { content?: unknown }[]).map((m) => (typeof m.content === "string" ? m.content : ""));
    const summaryAt = msgs.findIndex((m) => m.includes("## Goal"));
    const ledgerAt = msgs.findLastIndex((m) => m.includes(LEDGER_HEADING));
    expect(summaryAt).toBeGreaterThan(0);
    expect(ledgerAt).toBeGreaterThan(summaryAt);
    expect(msgs[ledgerAt]).toContain(`"${SENTENCE}"`);
    expect(msgs[ledgerAt]).toContain("only the user retires it");
    db.close();
  });
});
