import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
import { runWithInactivityTimeout } from "../src/graph/engine/guards.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const manifest: GraphManifestSpec = {
  id: "wd-fresh",
  version: "1.0.0",
  tier: "auto",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 8, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\n${s} notes`).join("\n");

function makeScratch(prefix: string): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

describe("watchdog freshWindow and repeated no-op bound", () => {
  test("runWithInactivityTimeout with freshWindow skips stale pre-check without mutating lastProgressAtMs, and still catches a stall", async () => {
    const stale = Date.now() - 5_000;
    const rc = { watchdogMs: 60, lastProgressAtMs: stale, lastStreamAtMs: 0, opts: {} } as unknown as RunContext;
    const ok = await runWithInactivityTimeout(rc, "compaction(loop-1)", async () => {
      await sleep(20);
      return "ok";
    }, { freshWindow: true });
    expect(ok).toBe("ok");
    expect(rc.lastProgressAtMs).toBe(stale);

    await expect(
      runWithInactivityTimeout(rc, "compaction(loop-1)", async () => {
        await sleep(200);
        return "too-late";
      }, { freshWindow: true }),
    ).rejects.toThrow("exceeded during compaction(loop-1)");
  });

  test("governBeforeTurn attempts compaction even when lastProgressAtMs is stale", async () => {
    const { root, stateDir } = makeScratch("lma-wd-compact-stale-");
    const db = openLog(":memory:");
    const runId = "compact-stale";
    startRun(db, runId);
    try {
      const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
      const persisted: PersistedGraphState = {
        runId,
        manifest,
        registrySnapshot: desugared.registrySnapshot,
        planEnvelope: desugared.planEnvelope,
        cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
      };
      const opts: GraphExecutorOptions = {
        mode: "build",
        projectRoot: root,
        stateDir,
        forceCompaction: true,
        inactivityWatchdogMs: 100,
        profile: { ...OPENCODE_GO, passBack: "none", governor: { reminderTokens: 800, soonFraction: 0.45, nowFraction: 0.85 } },
      };
      const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
      let calls = 0;
      const provider: Provider = {
        id: "compact-stale",
        capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
        async *send(_req: CompiledRequest): AsyncIterable<StreamEvent> {
          calls++;
          if (calls <= 4) {
            yield { type: "tool_call", index: 0, id: `c${calls}`, name: "read_file", args: { path: `f${calls}.txt` } };
            yield { type: "finish", reason: "tool_calls" };
            return;
          }
          yield { type: "text", delta: SUMMARY };
          yield { type: "finish", reason: "stop" };
        },
      };
      const never = new AbortController().signal;
      for (let i = 0; i < 4; i++) {
        const sent = await sendModelTurn(rc, provider, "loop-1", i === 0 ? "go" : undefined, never);
        sent.record({ nodeId: "loop-1", proposalCount: 1, stopReason: sent.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
        const items = [];
        for (const p of sent.turn.proposals) {
          if (p.toolCallId) items.push(...appendToolResult(rc, p.toolCallId, true, "x".repeat(1200)));
        }
        noteAppended(rc, items);
      }
      rc.lastProgressAtMs = Date.now() - 500;
      const outcome = await governBeforeTurn(rc, provider, "loop-1", "loop-1", []);
      expect(outcome).toBeNull();
      expect(calls).toBeGreaterThan(4);
    } finally {
      db.close();
    }
  });

  test("repeated slow output-limit turns with no progress still stop on no_progress", async () => {
    const { root, stateDir } = makeScratch("lma-wd-noop-stop-");
    const db = openLog(":memory:");
    let calls = 0;
    const provider: Provider = {
      id: "always-slow-trunc",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "required" },
      async *send(): AsyncIterable<StreamEvent> {
        calls++;
        for (let i = 0; i < 4; i++) {
          await sleep(50);
          yield { type: "reasoning", field: "reasoning_content", delta: `t${i} ` } as StreamEvent;
        }
        yield { type: "finish", reason: "length" } as StreamEvent;
      },
    };
    try {
      const out = await runGraph(db, "noop-stop", manifest, { mode: "build", projectRoot: root, stateDir, inactivityWatchdogMs: 100, provider });
      expect(out.status).toBe("failed");
      expect((out as { reason: string }).reason).toBe("no_progress");
      expect(calls).toBeLessThan(manifest.nodes[0]!.maxIterations!);
      expect(readRun(db, "noop-stop").some((e) => e.kind === "run.failed")).toBe(true);
    } finally {
      db.close();
    }
  });
});
