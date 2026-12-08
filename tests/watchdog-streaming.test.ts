import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { markStreamActivity, runWithInactivityTimeout } from "../src/graph/engine/guards.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "watchdog-streaming",
  version: "1.0.0",
  tier: "auto",
  entryNodeId: "r-1",
  nodes: [
    { id: "r-1", kind: "reason", prompt: "Step 1" },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "r-1", to: "stop-1" }],
};

function slowStream(gapMs: number, chunks: number): Provider {
  return {
    id: "slow-stream",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(_req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      for (let i = 0; i < chunks; i++) {
        await new Promise((r) => setTimeout(r, gapMs));
        if (signal.aborted) {
          yield { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 };
          return;
        }
        yield { type: i % 2 === 0 ? "text" : "reasoning", ...(i % 2 === 0 ? {} : { field: "reasoning_content" as const }), delta: `c${i} ` } as StreamEvent;
      }
      yield { type: "finish", reason: "stop" };
    },
  } as Provider;
}

async function run(provider: Provider, watchdogMs: number) {
  const base = mkdtempSync(join(tmpdir(), "lma-wd-stream-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  try {
    return await runGraph(db, "wd-stream", manifest, { mode: "build", projectRoot: root, stateDir, inactivityWatchdogMs: watchdogMs, provider });
  } finally {
    db.close();
  }
}

describe("inactivity watchdog during a streaming model call", () => {
  test("a call that keeps streaming past the watchdog is not killed", async () => {
    const out = await run(slowStream(40, 8), 150);
    expect(out.status).toBe("succeeded");
  });

  test("a call that goes silent past the watchdog still fails", async () => {
    const out = await run(slowStream(400, 2), 150);
    expect(out.status).toBe("failed");
    expect((out as unknown as { reason: string }).reason).toBe("no_progress");
  });

  test("stream time keeps only its own call alive, not the next one", async () => {
    const rc = { watchdogMs: 100, lastProgressAtMs: Date.now(), lastStreamAtMs: 0, opts: {} } as unknown as RunContext;
    const streamed = await runWithInactivityTimeout(rc, "model", async () => {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 40));
        markStreamActivity(rc);
      }
      return "ok";
    });
    expect(streamed).toBe("ok");
    await expect(runWithInactivityTimeout(rc, "model", async () => "late")).rejects.toThrow("exceeded before model");
  });
});
