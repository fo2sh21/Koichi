import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { catalogExecOpts } from "../src/tools/code-graph-registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function validSummary(): string {
  return [
    "## Goal",
    "Test",
    "## Done",
    "- Did step",
    "## Decisions",
    "Keep rules",
    "## Files touched",
    "a.ts",
    "## Failed attempts",
    "none",
    "## Open problems",
    "none",
    "## Next",
    "Continue",
  ].join("\n");
}

const manifest: GraphManifestSpec = {
  id: "rt9-partial-compaction",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 8, prompt: "read big.txt repeatedly", terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function setup(mode: "fatal" | "invalid" | "ok") {
  const base = mkdtempSync(join(tmpdir(), "rt9-partial-compact-"));
  dirs.push(base);
  const db = openLog(":memory:");
  const projectRoot = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(projectRoot);
  mkdirSync(stateDir);
  writeFileSync(join(projectRoot, "big.txt"), "X".repeat(12_000));
  const profile = localProfile("http://127.0.0.1:1", {
    wire: "openai",
    passBack: "none",
    maxOutputTokens: 1024,
    sessionHeader: "x-sess-id",
    governor: { effectiveWindow: 16_000, softWindow: 16_000, soonFraction: 0.45, nowFraction: 0.7 },
  });
  const { registry, codeGraph } = catalogExecOpts(defaultCatalog(), effectiveCodeGraph(undefined, undefined));
  let turn = 0;
  let summaryCalls = 0;
  let firstSid: string | undefined;
  const requestSids: (string | undefined)[] = [];
  const provider: Provider = {
    id: "stub",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none", wire: "openai" },
    async *send(req: CompiledRequest): AsyncIterable<StreamEvent> {
      const sid = req.headers?.["x-sess-id"];
      requestSids.push(typeof sid === "string" ? sid : undefined);
      const msgs = (req.body as { messages: { content?: unknown }[] }).messages;
      const txt = JSON.stringify(msgs[msgs.length - 1] ?? "");
      if (txt.includes("Write a summary")) {
        summaryCalls++;
        if (summaryCalls === 1) {
          yield { type: "text", delta: validSummary() + "\n" + "z".repeat(20_000) };
          yield { type: "usage", usage: { inputTokens: 200, outputTokens: 50 } };
          yield { type: "finish", reason: "stop" };
          return;
        }
        if (mode === "fatal" && summaryCalls === 2) {
          yield { type: "error", kind: "auth", message: "pass 2 failed", fallbackEligible: false, attempts: 1 };
          return;
        }
        if (mode === "invalid" && summaryCalls <= 4) {
          yield { type: "text", delta: "not a summary" };
          yield { type: "usage", usage: { inputTokens: 200, outputTokens: 10 } };
          yield { type: "finish", reason: "stop" };
          return;
        }
        yield { type: "text", delta: validSummary() };
        yield { type: "usage", usage: { inputTokens: 200, outputTokens: 50 } };
        yield { type: "finish", reason: "stop" };
        return;
      }
      turn++;
      firstSid ??= typeof sid === "string" ? sid : undefined;
      if (turn === 1) {
        yield { type: "text", delta: "t1" };
        yield { type: "tool_call", index: 0, id: "c1", name: "list_dir", args: { path: "." } };
        yield { type: "usage", usage: { inputTokens: 1_500, outputTokens: 40 } };
        yield { type: "finish", reason: "tool_calls" };
        return;
      }
      if (turn === 2) {
        yield { type: "text", delta: "t2" };
        yield { type: "tool_call", index: 0, id: "c2", name: "read_file", args: { path: "big.txt" } };
        yield { type: "usage", usage: { inputTokens: 4_000, outputTokens: 40 } };
        yield { type: "finish", reason: "tool_calls" };
        return;
      }
      if (turn === 3) {
        yield { type: "text", delta: "t3" };
        yield { type: "tool_call", index: 0, id: "c3", name: "read_file", args: { path: "big.txt" } };
        yield { type: "usage", usage: { inputTokens: 13_000, outputTokens: 40 } };
        yield { type: "finish", reason: "tool_calls" };
        return;
      }
      yield { type: "text", delta: "done" };
      yield { type: "finish", reason: "stop" };
    },
  };
  const runId = `rt9-partial-${mode}`;
  return {
    db,
    projectRoot,
    stateDir,
    profile,
    registry,
    codeGraph,
    provider,
    runId,
    firstSid: () => firstSid,
    requestSids,
    summaryCalls: () => summaryCalls,
  };
}

const payload = (e: { payload: string }) => JSON.parse(e.payload) as Record<string, unknown>;

test("fatal failure after a committed compaction rewrite logs governor.compacted and resume sees the rotated session id", async () => {
  const s = setup("fatal");
  try {
    await runGraph(s.db, s.runId, manifest, {
      mode: "build",
      projectRoot: s.projectRoot,
      stateDir: s.stateDir,
      registry: s.registry,
      codeGraph: s.codeGraph,
      profile: s.profile,
      provider: s.provider,
    });
    const events = readRun(s.db, s.runId);
    expect(events.filter((e) => e.kind === "transcript.rewrite" && e.payload.includes('"kind":"compaction"')).length).toBeGreaterThan(0);
    const compacted = events.filter((e) => e.kind === "governor.compacted");
    expect(compacted).toHaveLength(1);
    const c = payload(compacted[0]!);
    expect(c.nodeId).toBe("loop-1");
    expect(Array.isArray(c.steps)).toBe(true);
    expect((c.steps as { strategy: string }[]).some((x) => x.strategy === "summarize")).toBe(true);
    expect(typeof c.sessionId).toBe("string");
    const rotated = c.sessionId as string;
    expect(rotated).not.toBe(s.firstSid());
    expect(events.filter((e) => e.kind === "governor.compaction_failed")).toHaveLength(0);

    const beforeResume = s.requestSids.length;
    await resumeGraph(s.db, s.runId, {
      mode: "build",
      projectRoot: s.projectRoot,
      stateDir: s.stateDir,
      registry: s.registry,
      codeGraph: s.codeGraph,
      profile: s.profile,
      provider: s.provider,
    });
    expect(s.requestSids.length).toBeGreaterThan(beforeResume);
    expect(s.requestSids[beforeResume]).toBe(rotated);
  } finally {
    s.db.close();
  }
});

test("SummaryFailed on the second pass logs committed compaction steps, rotates once, and still returns summary_failed", async () => {
  const s = setup("invalid");
  try {
    const out = await runGraph(s.db, s.runId, manifest, {
      mode: "build",
      projectRoot: s.projectRoot,
      stateDir: s.stateDir,
      registry: s.registry,
      codeGraph: s.codeGraph,
      profile: s.profile,
      provider: s.provider,
    });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("context_overflow");
    expect(s.summaryCalls()).toBe(4);
    const events = readRun(s.db, s.runId);
    const compacted = events.filter((e) => e.kind === "governor.compacted");
    expect(compacted).toHaveLength(1);
    const c = payload(compacted[0]!);
    expect((c.steps as { strategy: string }[]).map((x) => x.strategy)).toEqual(["summarize"]);
    expect(typeof c.sessionId).toBe("string");
    expect(c.sessionId).not.toBe(s.firstSid());
    expect(events.filter((e) => e.kind === "governor.compaction_failed")).toHaveLength(1);
  } finally {
    s.db.close();
  }
});

test("successful two-pass compaction logs one governor.compacted event with both steps", async () => {
  const s = setup("ok");
  try {
    await runGraph(s.db, s.runId, manifest, {
      mode: "build",
      projectRoot: s.projectRoot,
      stateDir: s.stateDir,
      registry: s.registry,
      codeGraph: s.codeGraph,
      profile: s.profile,
      provider: s.provider,
    });
    const events = readRun(s.db, s.runId);
    const compacted = events.filter((e) => e.kind === "governor.compacted");
    expect(compacted).toHaveLength(1);
    const c = payload(compacted[0]!);
    expect((c.steps as { strategy: string }[]).map((x) => x.strategy)).toEqual(["summarize", "summarize"]);
    expect(typeof c.sessionId).toBe("string");
    expect(c.sessionId).not.toBe(s.firstSid());
  } finally {
    s.db.close();
  }
});
