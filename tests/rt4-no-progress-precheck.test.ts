import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

const manifest = {
  id: "lane-c-wd",
  version: "1.0.0",
  tier: "auto",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 6, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
} as GraphManifestSpec;

// da1b674aa9817b99-t1-fold-1: turns 7630 (78 s) and 7634 (100 s) both streamed 32768 reasoning tokens and ended
// "length" with nothing usable; run.failed 7640 "inactivity watchdog (60000ms) exceeded before compaction(loop-1)"
// fired 76 ms after the second turn, so the compaction (and any later turn) was never attempted.
function slowTruncatedThenAnswer(): Provider & { calls: number } {
  const p = {
    calls: 0,
    id: "slow-trunc",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "required" },
    async *send(_req: CompiledRequest, _signal: AbortSignal): AsyncIterable<StreamEvent> {
      p.calls++;
      if (p.calls <= 2) {
        for (let i = 0; i < 5; i++) {
          await new Promise((r) => setTimeout(r, 60));
          yield { type: "reasoning", field: "reasoning_content", delta: `thinking ${i} ` } as StreamEvent;
        }
        yield { type: "finish", reason: "length" } as StreamEvent;
        return;
      }
      yield { type: "text", delta: "done" } as StreamEvent;
      yield { type: "finish", reason: "stop" } as StreamEvent;
    },
  };
  return p as unknown as Provider & { calls: number };
}

test("two slow output-limit turns do not end the run in a watchdog pre-check before the next step is tried", async () => {
  const base = mkdtempSync(join(tmpdir(), "lane-c-wd-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const provider = slowTruncatedThenAnswer();
  const db = openLog(":memory:");
  try {
    const out = await runGraph(db, "lane-c-wd", manifest, { mode: "build", projectRoot: root, stateDir, inactivityWatchdogMs: 150, provider });
    const failed = readRun(db, "lane-c-wd").find((e) => e.kind === "run.failed");
    expect({ status: out.status, calls: provider.calls, failed: failed ? String(failed.payload) : null }).toMatchObject({ calls: 3 });
  } finally {
    db.close();
  }
});
