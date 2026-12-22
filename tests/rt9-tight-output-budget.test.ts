import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { encodeTranscriptItem, pairToolResults } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { appendToolResult, resolveOutputBudget } from "../src/graph/engine/tool-result.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { capToolCallId, parseToolCalls } from "../src/providers/parse-tools.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "rt9-tight-output",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function makeRc(runId: string) {
  const base = mkdtempSync(join(tmpdir(), "rt9-tight-output-"));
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
    profile: localProfile("http://127.0.0.1:1", {
      instructionFiles: "off",
      governor: { effectiveWindow: 1_000, soonFraction: 0.05, nowFraction: 0.85 },
    }),
  };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

function encodedIdBytes(id: string): number {
  return Buffer.byteLength(JSON.stringify(id), "utf8") - 2;
}

test("parser cleans control chars, caps encoded bytes, keeps normal ids, and dedupes collisions", () => {
  const normal = parseToolCalls({
    content: "",
    reasoningTexts: [],
    toolNames: ["read_file"],
    nativeCalls: [{ index: 0, id: "call_normal", name: "read_file", args: { path: "a" } }],
    finishReason: "tool_calls",
  });
  expect(normal.calls[0]!.id).toBe("call_normal");

  expect(capToolCallId("\x00".repeat(64))).toBe("_".repeat(64));
  const wide = capToolCallId("é".repeat(64));
  expect(encodedIdBytes(wide)).toBeLessThanOrEqual(64);
  expect(wide).toBe("é".repeat(32));

  const r = parseToolCalls({
    content: "",
    reasoningTexts: [],
    toolNames: ["read_file"],
    nativeCalls: [
      { index: 0, id: "\x00".repeat(64), name: "read_file", args: { path: "a" } },
      { index: 1, id: "_".repeat(64), name: "read_file", args: { path: "b" } },
      { index: 2, id: "z".repeat(70) + "1", name: "read_file", args: { path: "c" } },
      { index: 3, id: "z".repeat(70) + "2", name: "read_file", args: { path: "d" } },
    ],
    finishReason: "tool_calls",
  });
  const ids = r.calls.map((c) => c.id);
  expect(new Set(ids).size).toBe(4);
  expect(ids[0]).toBe("_".repeat(64));
  for (const id of ids) expect(encodedIdBytes(id)).toBeLessThanOrEqual(64);
});

test("64-char id on the minimal budget keeps its recall handle inside the budget", () => {
  const { db, rc } = makeRc("tight-handle");
  try {
    const budget = resolveOutputBudget(rc);
    const ev = appendEvent(db, "tight-handle", "tool.result", { tool: "read_file", ok: true }, { actor: "tool" });
    const tr = appendToolResult(rc, "c".repeat(64), true, "A".repeat(5_000), "tool")[0] as {
      kind: "tool_result";
      toolCallId: string;
      ok: boolean;
      content: string;
    };
    expect(tr.toolCallId).toBe("c".repeat(64));
    expect(Buffer.byteLength(encodeTranscriptItem(tr), "utf8")).toBeLessThanOrEqual(budget);
    expect(tr.content).toBe(`spilled:o${ev.seq}`);
  } finally {
    db.close();
  }
});

test("old log long id keeps pairing and minimal stub even when it exceeds the budget", () => {
  const { db, rc } = makeRc("tight-old-id");
  try {
    const budget = resolveOutputBudget(rc);
    const ev = appendEvent(db, "tight-old-id", "tool.result", { tool: "read_file", ok: true }, { actor: "tool" });
    const oldId = "old_" + "x".repeat(130);
    const tr = appendToolResult(rc, oldId, true, "ok", "tool")[0] as {
      kind: "tool_result";
      toolCallId: string;
      ok: boolean;
      content: string;
    };
    expect(tr.toolCallId).toBe(oldId);
    expect(tr.content).toBe(`spilled:o${ev.seq}`);
    expect(Buffer.byteLength(encodeTranscriptItem(tr), "utf8")).toBeGreaterThan(budget);
    const paired = pairToolResults([
      { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: oldId, idGenerated: false, name: "read_file", args: {} }] },
      tr,
    ]);
    expect(paired.synthesized.length).toBe(0);
    expect(paired.droppedOrphans).toBe(0);
  } finally {
    db.close();
  }
});

test("old log ids keep pairing up to 512 characters and larger over-budget ids are capped", () => {
  const { db, rc } = makeRc("tight-boundary");
  try {
    const budget = resolveOutputBudget(rc);
    const id512 = "c".repeat(512);
    expect(Buffer.byteLength(encodeTranscriptItem({ kind: "tool_result", toolCallId: id512, ok: true, content: "" }), "utf8")).toBeGreaterThan(budget);
    const kept = appendToolResult(rc, id512, true, "ok", "tool")[0] as { kind: "tool_result"; toolCallId: string };
    expect(kept.toolCallId).toBe(id512);

    const id513 = "c".repeat(513);
    const capped = appendToolResult(rc, id513, true, "ok", "tool")[0] as { kind: "tool_result"; toolCallId: string; ok: boolean; content: string };
    expect(capped.toolCallId).toBe("c".repeat(64));
    expect(Buffer.byteLength(encodeTranscriptItem(capped), "utf8")).toBeLessThanOrEqual(budget);
  } finally {
    db.close();
  }
});

test("normal id spill still uses the full recall stub and a control-heavy parsed id fits", () => {
  const { db, rc } = makeRc("tight-normal");
  try {
    const budget = resolveOutputBudget(rc);
    const ev = appendEvent(db, "tight-normal", "tool.result", { tool: "read_file", ok: true }, { actor: "tool" });
    const full = appendToolResult(rc, "call_1", true, "A".repeat(5_000), "tool")[0] as {
      kind: "tool_result";
      toolCallId: string;
      ok: boolean;
      content: string;
    };
    expect(full.content).toContain(`[output spilled: 5000 chars; context_expand("o${ev.seq}") shows it]`);
    expect(Buffer.byteLength(encodeTranscriptItem(full), "utf8")).toBeLessThanOrEqual(budget);

    const id = capToolCallId("\x00".repeat(64));
    const ev2 = appendEvent(db, "tight-normal", "tool.result", { tool: "read_file", ok: true }, { actor: "tool" });
    const tr = appendToolResult(rc, id, true, "A".repeat(500), "tool")[0] as {
      kind: "tool_result";
      toolCallId: string;
      ok: boolean;
      content: string;
    };
    expect(tr.toolCallId).toBe(id);
    expect(Buffer.byteLength(encodeTranscriptItem(tr), "utf8")).toBeLessThanOrEqual(budget);
    expect(tr.content).toBe(`spilled:o${ev2.seq}`);
  } finally {
    db.close();
  }
});
