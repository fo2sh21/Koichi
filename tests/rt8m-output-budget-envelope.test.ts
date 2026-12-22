import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { encodeTranscriptItem } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { appendToolResult, resolveOutputBudget } from "../src/graph/engine/tool-result.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { parseToolCalls } from "../src/providers/parse-tools.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "rt8m-332",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function makeRc(runId: string, governor: NonNullable<GraphExecutorOptions["profile"]>["governor"]) {
  const base = mkdtempSync(join(tmpdir(), "rt8m-332-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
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
  const opts: GraphExecutorOptions = {
    mode: "build",
    projectRoot: root,
    stateDir,
    profile: localProfile("http://localhost:1", { instructionFiles: "off", governor }),
  };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

test("small soonFraction on minimum valid window keeps recall handle whole and encoded item within budget", () => {
  const { db, rc } = makeRc("r332-small", { effectiveWindow: 1_000, soonFraction: 0.05, nowFraction: 0.85 });
  try {
    const budget = resolveOutputBudget(rc);
    expect(budget).toBe(135);
    const items = appendToolResult(rc, "call0_0", true, "x".repeat(5_000));
    const item = items[0]!;
    expect(item.kind).toBe("tool_result");
    const encodedBytes = Buffer.byteLength(encodeTranscriptItem(item), "utf8");
    const content = item.kind === "tool_result" ? item.content : "";
    expect(encodedBytes).toBeLessThanOrEqual(budget);
    expect(content).toContain("context_expand");
  } finally {
    db.close();
  }
});

test("tight spill after a logged tool.result keeps that result's recall handle", () => {
  const { db, rc } = makeRc("r332-handle", { effectiveWindow: 1_000, soonFraction: 0.05, nowFraction: 0.85 });
  try {
    const output = "x".repeat(5_000);
    appendEvent(db, "r332-handle", "tool.result", { tool: "read_file", ok: true, output }, { actor: "tool" });
    const items = appendToolResult(rc, "call0_0", true, output);
    const content = items[0]!.kind === "tool_result" ? items[0]!.content : "";
    expect(content).toMatch(/context_expand\("o\d+"\)/);
  } finally {
    db.close();
  }
});

test("long toolCallId is capped so encoded empty tool_result fits resolved output budget", () => {
  const { db, rc } = makeRc("r332-id", { effectiveWindow: 1_000, soonFraction: 0.45, nowFraction: 0.85 });
  try {
    const budget = resolveOutputBudget(rc);
    const longId = "c".repeat(budget + 50);
    const items = appendToolResult(rc, longId, true, "hello");
    const item = items[0]!;
    const encodedBytes = Buffer.byteLength(encodeTranscriptItem(item), "utf8");
    expect(encodedBytes).toBeLessThanOrEqual(budget);
  } finally {
    db.close();
  }
});

test("a long id from an older log still pairs with its call when it fits the budget", () => {
  const { db, rc } = makeRc("r332-old-id", { effectiveWindow: 200_000, soonFraction: 0.45, nowFraction: 0.85 });
  try {
    const longId = "c".repeat(200);
    const item = appendToolResult(rc, longId, true, "hello")[0]!;
    expect(item.kind === "tool_result" ? item.toolCallId : "").toBe(longId);
  } finally {
    db.close();
  }
});

test("parseToolCalls caps over-long ids once for calls and broken calls", () => {
  const first = "z".repeat(200);
  const second = "y".repeat(200);
  const r = parseToolCalls({
    content: "",
    reasoningTexts: [],
    nativeCalls: [
      { index: 0, id: first, name: "read_file", args: { path: "a" } },
      { index: 1, id: second, name: "read_file", args: "{bad" },
    ],
    finishReason: "tool_calls",
    toolNames: ["read_file"],
  });
  expect(r.calls[0]!.id.length).toBe(64);
  expect(r.broken[0]!.id.length).toBe(64);
  expect(r.calls[0]!.id).not.toBe(r.broken[0]!.id);
});
