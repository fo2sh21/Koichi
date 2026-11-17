import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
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
  const base = join(tmpdir(), `lma-mixed-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  writeFileSync(join(root, "b.txt"), "beta");
  return { db: openLog(":memory:"), opts: { mode: "build" as const, projectRoot: root, stateDir } };
}

const loop = (prompt?: string): GraphManifestSpec => ({
  id: "mixed-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true }, ...(prompt ? { prompt } : {}) },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

describe("mixed valid and broken tool calls", () => {
  test("reads plus a broken call: the reads run, the broken call gets an error result", async () => {
    const { db, opts } = setup("reads-broken");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "r1", name: "read_file", args: { path: "a.txt" } }, { id: "bad1", name: "read_file", args: "{oops" }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "reads-broken", loop("read a file"), { ...opts, provider });
    expect(out.status).toBe("succeeded");

    const items = projectedTranscript(db, "reads-broken").map((r) => loadTranscriptItem(db, r.blob_ref));
    const results = items.filter((i) => i.kind === "tool_result");
    const r1 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "r1");
    const bad1 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "bad1");
    expect(r1).toMatchObject({ ok: true });
    expect(bad1?.ok).toBe(false);
    expect(bad1?.kind === "tool_result" && bad1.content.startsWith("malformed tool call: ")).toBe(true);

    const toolResults = readRun(db, "reads-broken").filter((e) => e.kind === "tool.result");
    expect(toolResults.length).toBe(1);

    const assistants = items.filter((i) => i.kind === "assistant");
    expect(assistants.length).toBeGreaterThan(0);
    const firstCalls = assistants[0]!.kind === "assistant" ? assistants[0]!.toolCalls.map((c) => c.id) : [];
    expect(firstCalls).toEqual(["r1", "bad1"]);
  });

  test("a write plus a broken call: nothing runs, every call gets an error result", async () => {
    const { db, opts } = setup("write-broken");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "w1", name: "write_file", args: { path: "c.txt", content: "x" } }, { id: "bad1", name: "read_file", args: "{oops" }] }),
      stubTurn({ text: "done" }),
    ]);
    const out = await runGraph(db, "write-broken", loop("write a file"), { ...opts, provider });
    expect(out.status).not.toBe("failed");

    expect(existsSync(join(opts.projectRoot, "c.txt"))).toBe(false);
    const kinds = readRun(db, "write-broken").map((e) => e.kind);
    expect(kinds.filter((k) => k === "tool.result").length).toBe(0);
    expect(kinds.filter((k) => k === "tool.approved").length).toBe(0);

    const items = projectedTranscript(db, "write-broken").map((r) => loadTranscriptItem(db, r.blob_ref));
    const results = items.filter((i) => i.kind === "tool_result");
    const w1 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "w1");
    const bad1 = results.find((i) => i.kind === "tool_result" && i.toolCallId === "bad1");
    expect(w1?.ok).toBe(false);
    expect(w1?.kind === "tool_result" && w1.content.startsWith("not run: ")).toBe(true);
    expect(bad1?.ok).toBe(false);
    expect(bad1?.kind === "tool_result" && bad1.content.startsWith("malformed tool call: ")).toBe(true);
  });

  test("every request after a broken turn pairs each tool call with exactly one result", async () => {
    const { db, opts } = setup("pairing");
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "r1", name: "read_file", args: { path: "a.txt" } }, { id: "bad1", name: "read_file", args: "{oops" }] }),
      stubTurn({ text: "done" }),
    ]);
    await runGraph(db, "pairing", loop("read a file"), { ...opts, provider });
    expect(provider.requests.length).toBeGreaterThan(1);
    const messages = (provider.requests[1]!.body.messages ?? []) as Record<string, unknown>[];
    const callIds: string[] = [];
    const resultIds: string[] = [];
    for (const m of messages) {
      const calls = m["tool_calls"] as { id?: unknown }[] | undefined;
      if (Array.isArray(calls)) {
        for (const c of calls) if (typeof c.id === "string") callIds.push(c.id);
      }
      if (m["role"] === "tool" && typeof m["tool_call_id"] === "string") resultIds.push(m["tool_call_id"] as string);
    }
    expect(callIds.length).toBeGreaterThan(0);
    expect(new Set(callIds).size).toBe(callIds.length);
    expect(new Set(resultIds).size).toBe(resultIds.length);
    expect([...callIds].sort()).toEqual([...resultIds].sort());
  });

  test("repeated broken-only turns trip the repeated_failures breaker", async () => {
    const { db, opts } = setup("broken-only");
    const provider = createStubProvider((_req, turn) =>
      stubTurn({ calls: [{ id: `bad${turn}`, name: "read_file", args: "{oops" }] }),
    );
    const out = await runGraph(db, "broken-only", loop("read a file"), { ...opts, provider });
    expect(out.status).not.toBe("succeeded");
    expect((out.pauseReason ?? out.reason) as string).toBe("repeated_failures");
  });
});
