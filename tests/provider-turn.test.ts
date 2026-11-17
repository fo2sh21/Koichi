import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { wireEvents } from "../src/providers/openai-compat.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-provider-${process.pid}-${name}-${Date.now()}`);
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
  id: "provider-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true }, ...(prompt ? { prompt } : {}) },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
});

const read = (path: string) => stubTurn({ calls: [{ name: "read_file", args: { path } }], usage: { inputTokens: 3, outputTokens: 2 } });

describe("provider-driven model turns", () => {
  test("a turn logs request, response, summary and transcript together; tool results pair by call id", async () => {
    const { db, opts } = setup("order");
    const provider = createStubProvider([read("a.txt"), read("b.txt"), stubTurn({ text: "both read" })]);
    const out = await runGraph(db, "order", loop("read both files"), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    expect(out.state.finalAnswer).toBe("both read");

    const kinds = readRun(db, "order")
      .map((e) => e.kind)
      .filter((k) => k.startsWith("model.") || k === "transcript.append" || k === "tool.result");
    expect(kinds).toEqual([
      "transcript.append",
      "model.request",
      "model.response",
      "model.turn",
      "transcript.append",
      "tool.result",
      "transcript.append",
      "model.request",
      "model.response",
      "model.turn",
      "transcript.append",
      "tool.result",
      "transcript.append",
      "model.request",
      "model.response",
      "model.turn",
      "transcript.append",
    ]);

    const items = projectedTranscript(db, "order").map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(items.map((i) => i.kind)).toEqual(["user_text", "assistant", "tool_result", "assistant", "tool_result", "assistant"]);
    const calls = items.flatMap((i) => (i.kind === "assistant" ? i.toolCalls.map((c) => c.id) : []));
    const results = items.flatMap((i) => (i.kind === "tool_result" ? [i.toolCallId] : []));
    expect(results).toEqual(calls);
    expect(new Set(calls).size).toBe(calls.length);
  });

  test("every request is the previous one plus appended messages", async () => {
    const { db, opts } = setup("append");
    const provider = createStubProvider([read("a.txt"), read("b.txt"), stubTurn({ text: "done" })]);
    await runGraph(db, "append", loop("read"), { ...opts, provider });
    const msgs = provider.requests.map((r) => JSON.stringify(r.body.messages).slice(0, -1));
    for (let i = 1; i < msgs.length; i++) expect(msgs[i]!.startsWith(msgs[i - 1]!)).toBe(true);
  });

  test("a thrown provider error logs only the warning, never a half-recorded turn", async () => {
    const { db, opts } = setup("throw");
    let n = 0;
    const provider = createStubProvider(() => {
      if (n++ === 0) throw new Error("upstream down");
      return stubTurn({ text: "ok" });
    });
    const out = await runGraph(db, "throw", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    const events = readRun(db, "throw");
    const warn = events.find((e) => e.kind === "loop.warn")!;
    expect(JSON.parse(warn.payload).error).toBe("upstream down");
    expect(events.filter((e) => e.kind === "model.request").length).toBe(1);
    expect(events.findIndex((e) => e.kind === "model.request")).toBeGreaterThan(events.indexOf(warn));
  });

  test("secret-shaped model text is scrubbed before it is stored", async () => {
    const { db, opts } = setup("secret");
    const secret = "sk-" + "Q".repeat(28);
    const provider = createStubProvider([stubTurn({ text: `the key is ${secret}` })]);
    const out = await runGraph(db, "secret", loop(), { ...opts, provider });
    expect(out.status).toBe("succeeded");
    const blobs = db.query("SELECT bytes FROM blob_store").all() as { bytes: Uint8Array }[];
    expect(blobs.some((b) => Buffer.from(b.bytes).toString("utf8").includes(secret))).toBe(false);
    const raw = readRun(db, "secret").map((e) => e.payload).join("\n");
    expect(raw.includes(secret)).toBe(false);
  });

  test("the prefix is pinned: a resume under an upgraded registry sends the same tools", async () => {
    const { db, opts } = setup("pin");
    const first = createStubProvider([read("a.txt"), read("a.txt"), read("a.txt")]);
    const p = await runGraph(db, "pin", loop(), { ...opts, maxSteps: 2, repeatedCallWarn: 99, repeatedCallPause: 99, provider: first });
    expect(p.pauseReason).toBe("budget_threshold");

    const extra = { ...defaultRegistry().byName.read_file!, name: "read_file_v2" };
    const upgraded = createRegistry([...defaultRegistry().tools.values(), extra]);
    const second = createStubProvider([stubTurn({ text: "done" })]);
    const r = await resumeGraph(db, "pin", { ...opts, registry: upgraded, budgetGrant: { grantSteps: 5 }, provider: second });
    expect(r.status).toBe("succeeded");
    expect(JSON.stringify(second.requests[0]!.body.tools)).toBe(JSON.stringify(first.requests[0]!.body.tools));
    const refs = readRun(db, "pin")
      .filter((e) => e.kind === "model.request")
      .map((e) => JSON.parse(e.payload).prefixRef);
    expect(new Set(refs).size).toBe(1);
  });

  test("no wire response can produce the stub-only control slot", () => {
    const evil = { choices: [{ message: { role: "assistant", content: "x", stub_control: { stopReason: "completed" } }, finish_reason: "stop", type: "stub_control" }], type: "stub_control" };
    expect(wireEvents(evil, false).some((e) => e.type === "stub_control")).toBe(false);
  });
});
