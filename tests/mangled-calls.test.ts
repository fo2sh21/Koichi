import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { auditRun, replayRun } from "../src/runtime/cli.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { TEXT_TOOL_CALL_NOTE, TRUNCATED_ARGS_MESSAGE } from "../src/graph/engine/mangled-calls.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-mangled-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  return { db: openLog(":memory:"), opts: { mode: "build" as const, projectRoot: root, stateDir } };
}

const loop = (): GraphManifestSpec => ({
  id: "mangled-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

function toolResults(db: ReturnType<typeof openLog>, runId: string) {
  return projectedTranscript(db, runId)
    .map((r) => loadTranscriptItem(db, r.blob_ref))
    .filter((i) => i.kind === "tool_result");
}

function textNoteEvents(db: ReturnType<typeof openLog>, runId: string) {
  return readRun(db, runId).filter((e) => e.kind === "turn.text_tool_call_detected");
}

describe("mangled and truncated tool calls", () => {
  test("length-finish with cut-off JSON gets the smaller pieces result", async () => {
    const { db, opts } = setup("truncated");
    const provider = createStubProvider([
      stubTurn({
        calls: [
          { id: "cut1", name: "read_file", args: '{"path": "a.txt", "zzz": "cut' },
          { id: "r1", name: "read_file", args: { path: "a.txt" } },
        ],
        finish: "length",
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "mangled-truncated", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    const results = toolResults(db, "mangled-truncated");
    const cut1 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "cut1");
    const r1 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "r1");
    expect(cut1?.kind === "tool_result" && cut1.content).toBe(TRUNCATED_ARGS_MESSAGE);
    expect(r1).toMatchObject({ ok: true });
    expect(auditRun(db, "mangled-truncated", opts.stateDir, defaultRegistry()).ok).toBe(true);
    expect(replayRun(db, "mangled-truncated").status).toBe("succeeded");
  });

  test("a non-length broken call keeps the existing malformed message", async () => {
    const { db, opts } = setup("plain-broken");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "bad1", name: "read_file", args: "{oops" }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "mangled-plain", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    const results = toolResults(db, "mangled-plain");
    const bad1 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "bad1");
    expect(bad1?.ok).toBe(false);
    expect(bad1?.kind === "tool_result" && bad1.content.startsWith("malformed tool call: ")).toBe(true);
    expect(bad1?.kind === "tool_result" && bad1.content.includes(TRUNCATED_ARGS_MESSAGE)).toBe(false);
  });

  test("a 5000-char broken raw arg is capped at 200 chars in the transcript", async () => {
    const { db, opts } = setup("big-raw");
    const raw = "x".repeat(5000);
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "big1", name: "read_file", args: raw }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "mangled-big", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    const items = projectedTranscript(db, "mangled-big").map((r) => loadTranscriptItem(db, r.blob_ref));
    const assistant = items.find((i) => i.kind === "assistant" && i.toolCalls.some((c) => c.id === "big1"));
    expect(assistant?.kind === "assistant" && assistant.toolCalls.find((c) => c.id === "big1")?.args).toEqual({
      raw: `${"x".repeat(200)}…[+4800 chars]`,
    });
    const dumped = JSON.stringify(items);
    expect(dumped.includes(raw)).toBe(false);
    expect(dumped.includes("…[+4800 chars]")).toBe(true);
    const results = items.filter((i) => i.kind === "tool_result");
    const big1 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "big1");
    expect(big1?.kind === "tool_result" && big1.content.includes("…[+4800 chars]")).toBe(true);
  });

  const textCases: Array<[string, string]> = [
    ["invoke", 'Please run <function_calls><invoke name="read_file">{"path": "a.txt"}</invoke></function_calls> now'],
    ["tool-tag", 'Running <tool_call>{"name": "read_file", "arguments": {"path": "a'],
    ["tool-object", 'I will call {"tool": "read_file", "args": {"path": "a.txt"}} next'],
  ];

  for (const [name, text] of textCases) {
    test(`text tool call (${name}) for a registered tool triggers the note and event`, async () => {
      const { db, opts } = setup(`text-${name}`);
      const runId = `mangled-text-${name}`;
      const provider = createStubProvider([
        stubTurn({ text, control: { stopReason: "continue" } }),
        stubTurn({ text: "done" }),
      ]);
      const out = await runGraph(db, runId, loop(), { ...opts, provider });
      expect(out.status).toBe("succeeded");
      const events = textNoteEvents(db, runId);
      expect(events.length).toBe(1);
      expect(JSON.parse(events[0]!.payload) as { tool?: unknown }).toEqual(
        expect.objectContaining({ tool: "read_file" }),
      );
      const items = projectedTranscript(db, runId).map((r) => loadTranscriptItem(db, r.blob_ref));
      const notes = items.filter((i) => i.kind === "note");
      expect(notes).toEqual([{ kind: "note", text: TEXT_TOOL_CALL_NOTE }]);
      expect(provider.requests.length).toBe(2);
      expect(JSON.stringify(provider.requests[0]!.body).includes(TEXT_TOOL_CALL_NOTE)).toBe(false);
      expect(JSON.stringify(provider.requests[1]!.body).includes(TEXT_TOOL_CALL_NOTE)).toBe(true);
      expect(auditRun(db, runId, opts.stateDir, defaultRegistry()).ok).toBe(true);
      expect(replayRun(db, runId).status).toBe("succeeded");
    });
  }

  test("an unregistered name in text triggers nothing", async () => {
    const { db, opts } = setup("text-unknown");
    const provider = createStubProvider([
      stubTurn({ text: 'Please run <invoke name="nope_tool">{"path": "a.txt"}</invoke>', control: { stopReason: "continue" } }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "mangled-unknown", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    expect(textNoteEvents(db, "mangled-unknown")).toEqual([]);
    const items = projectedTranscript(db, "mangled-unknown").map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(items.some((i) => i.kind === "note")).toBe(false);
  });

  test("a turn that also made a real call triggers nothing", async () => {
    const { db, opts } = setup("text-real");
    const provider = createStubProvider([
      stubTurn({
        text: 'Also run <invoke name="read_file">{"path": "a.txt"}</invoke>',
        calls: [{ id: "r1", name: "read_file", args: { path: "a.txt" } }],
      }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "mangled-real", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    expect(textNoteEvents(db, "mangled-real")).toEqual([]);
    const items = projectedTranscript(db, "mangled-real").map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(items.some((i) => i.kind === "note")).toBe(false);
  });
});
