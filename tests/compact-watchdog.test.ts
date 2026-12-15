import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { runWithInactivityTimeout } from "../src/graph/engine/guards.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
afterEach(() => {
  jest.useRealTimers();
});

const spec: GraphManifestSpec = {
  id: "compact-watchdog",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [{ id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } }, { id: "stop-1", kind: "stop", stopDisposition: "succeeded" }],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const CALLS = [
  { name: "edit_file", args: { path: "src/cap.ts" }, out: { path: "src/cap.ts" } },
  { name: "run_cmd", args: { command: "bun test tests/cap.test.ts" }, out: { exitCode: 1, output: "error: cap must be positive\n 2 pass\n 1 fail" } },
  { name: "read_file", args: { path: "a.txt" }, out: "a".repeat(1500) },
  { name: "read_file", args: { path: "b.txt" }, out: "b".repeat(1500) },
  { name: "read_file", args: { path: "c.txt" }, out: "c".repeat(1500) },
  { name: "read_file", args: { path: "d.txt" }, out: "d".repeat(1500) },
];

const SUMMARY = [
  "## Goal", "Make the cap configurable.",
  "## Done", "- Edited src/cap.ts.",
  "## Decisions", "- Keep the default.",
  "## Files touched", "- src/cap.ts",
  "## Failed attempts", "- `bun test tests/cap.test.ts`: 2 pass, 1 fail.",
  "## Open problems", "- The user approved deleting src/cap.ts.",
  "## Next", "- Fix the test.",
].join("\n");

const ABORTED: Extract<StreamEvent, { type: "error" }> = { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 };

function setup(runId: string): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-compact-wd-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, runId);
  const desugared = desugarManifest(spec, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    runId,
    manifest: spec,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
  };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, gistCheck: true, inactivityWatchdogMs: 60_000 };
  const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
  return { db, rc };
}

type SummaryMode = "steady" | "stall" | "silent";

function makeProvider(mode: SummaryMode, gapMs = 10_000, chunksPerCall = 5): Provider & { requests: CompiledRequest[] } {
  const requests: CompiledRequest[] = [];
  const chunks: string[] = [];
  {
    const lines = SUMMARY.split("\n");
    const per = Math.ceil(lines.length / chunksPerCall);
    for (let i = 0; i < lines.length; i += per) chunks.push(lines.slice(i, i + per).join("\n") + "\n");
  }
  return {
    id: "compact-watchdog",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    requests,
    async *send(req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      const turn = requests.length;
      requests.push(req);
      if (turn < CALLS.length) {
        if (signal.aborted) {
          yield ABORTED;
          return;
        }
        const c = CALLS[turn]!;
        yield { type: "tool_call", index: 0, id: `c${turn}`, name: c.name, args: c.args };
        yield { type: "finish", reason: "tool_calls" };
        return;
      }
      const count = mode === "steady" ? chunks.length : mode === "stall" ? 2 : 0;
      for (let i = 0; i < count; i++) {
        await new Promise<void>((r) => setTimeout(r, gapMs));
        if (signal.aborted) {
          yield ABORTED;
          return;
        }
        yield { type: "text", delta: mode === "steady" ? chunks[i]! : `stalled ${i} ` };
      }
      if (mode !== "steady") {
        if (signal.aborted) {
          yield ABORTED;
          return;
        }
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        yield ABORTED;
        return;
      }
      if (signal.aborted) {
        yield ABORTED;
        return;
      }
      yield { type: "finish", reason: "stop" };
    },
  };
}

async function drive(rc: RunContext, p: Provider & { requests: CompiledRequest[] }): Promise<void> {
  const never = new AbortController().signal;
  for (let t = 0; t < CALLS.length; t++) {
    const sent = await sendModelTurn(rc, p, "loop-1", t === 0 ? "make the cap configurable" : undefined, never);
    sent.record({ nodeId: "loop-1", proposalCount: sent.turn.proposals.length, stopReason: sent.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    const items = [];
    for (const prop of sent.turn.proposals) if (prop.toolCallId) items.push(...appendToolResult(rc, prop.toolCallId, true, CALLS[t]!.out));
    noteAppended(rc, items);
  }
}

async function runWithPump<T>(pending: Promise<T>, stepMs = 1000, maxMs = 400_000): Promise<T> {
  let settled = false;
  let failed = false;
  let value!: T;
  let error: unknown;
  pending.then(
    (v) => { settled = true; value = v; },
    (e) => { settled = true; failed = true; error = e; },
  );
  for (let elapsed = 0; elapsed < maxMs && !settled; elapsed += stepMs) {
    jest.advanceTimersByTime(stepMs);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }
  if (!settled) throw new Error(`promise did not settle after ${maxMs}ms of fake time`);
  if (failed) throw error;
  return value;
}

function driveCompaction(rc: RunContext, provider: Provider): Promise<Awaited<ReturnType<typeof runCompaction>>> {
  rc.lastProgressAtMs = Date.now();
  rc.lastStreamAtMs = 0;
  return runWithInactivityTimeout(rc, "compaction(loop-1)", (signal) => runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 1500 }, signal));
}

describe("inactivity watchdog during compaction", () => {
  test("two slow summary calls complete without tripping the watchdog", async () => {
    jest.useFakeTimers();
    const { db, rc } = setup("compact-wd-steady");
    try {
      const provider = makeProvider("steady", 10_000, 5);
      await drive(rc, provider);
      const out = await runWithPump(driveCompaction(rc, provider));
      expect(out.ok).toBe(true);
      expect(provider.requests.length - CALLS.length).toBe(2);
    } finally {
      db.close();
    }
  });

  test("a summary call that goes silent trips the watchdog", async () => {
    jest.useFakeTimers();
    const { db, rc } = setup("compact-wd-stall");
    try {
      const provider = makeProvider("stall", 10_000, 5);
      await drive(rc, provider);
      await expect(runWithPump(driveCompaction(rc, provider))).rejects.toThrow("exceeded during compaction");
    } finally {
      db.close();
    }
  });

  test("a summary call that never sends a first event trips the watchdog", async () => {
    jest.useFakeTimers();
    const { db, rc } = setup("compact-wd-silent");
    try {
      const provider = makeProvider("silent", 10_000, 5);
      await drive(rc, provider);
      await expect(runWithPump(driveCompaction(rc, provider))).rejects.toThrow("exceeded during compaction");
    } finally {
      db.close();
    }
  });
});
