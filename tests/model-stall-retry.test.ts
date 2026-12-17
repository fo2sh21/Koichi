import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { CompiledRequest, Provider, StreamEvent } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "stall-retry",
  version: "1.0.0",
  tier: "auto",
  entryNodeId: "r-1",
  nodes: [
    { id: "r-1", kind: "reason", prompt: "Step 1" },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "r-1", to: "stop-1" }],
};

function stallsFirst(stalls: number): Provider & { calls: number } {
  const p = {
    calls: 0,
    id: "stall-first",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(_req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      p.calls++;
      if (p.calls <= stalls) {
        await new Promise((r) => setTimeout(r, 600));
        if (signal.aborted) {
          yield { type: "error", kind: "aborted", message: "aborted", fallbackEligible: false, attempts: 1 };
          return;
        }
      }
      yield { type: "text", delta: "done" };
      yield { type: "finish", reason: "stop" };
    },
  };
  return p as unknown as Provider & { calls: number };
}

async function run(stalls: number) {
  const base = mkdtempSync(join(tmpdir(), "stall-retry-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const provider = stallsFirst(stalls);
  try {
    const out = await runGraph(db, "stall-retry", manifest, { mode: "build", projectRoot: root, stateDir, inactivityWatchdogMs: 150, provider });
    const retries = readRun(db, "stall-retry").filter((e) => e.kind === "loop.warn" && JSON.stringify(e.payload).includes("model_stall_retry")).length;
    return { status: out.status, calls: provider.calls, retries };
  } finally {
    db.close();
  }
}

test("one stalled model call is retried and the run succeeds", async () => {
  const r = await run(1);
  expect(r).toEqual({ status: "succeeded", calls: 2, retries: 1 });
});

test("a second stall in the same turn still fails the run", async () => {
  const r = await run(2);
  expect(r.status).toBe("failed");
  expect(r.retries).toBe(1);
});
