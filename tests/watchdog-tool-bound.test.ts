import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runWithInactivityTimeout, toolIdleBound, TOOL_BOUND_GRACE_MS } from "../src/graph/engine/guards.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { ghTool } from "../src/tools/gh.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const seen: { signal?: AbortSignal } = {};
const seenAborted = (): boolean | undefined => seen.signal?.aborted;

function slowTool(bounded: boolean): ToolDef {
  return {
    name: "slow_read",
    description: "Reads slowly.",
    inputSchema: z.strictObject({}),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    validate: () => null,
    run: async (_args, ctx) => {
      seen.signal = ctx.signal;
      await sleep(500);
      return { ok: true };
    },
    ...(bounded ? { maxRunMs: () => 2_000 } : {}),
  };
}

const manifest: GraphManifestSpec = {
  id: "wd-tool-bound",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  planEnvelope: { allowedTools: ["slow_read"], maxEffectClass: "read", allowOutsideRoot: false },
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 4, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

async function runSlow(bounded: boolean) {
  const base = join(tmpdir(), `lma-wd-tool-${process.pid}-${bounded}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  try {
    const provider = createStubProvider([stubTurn({ calls: [{ id: "s1", name: "slow_read", args: {} }] }), stubTurn({ text: "done" })]);
    const res = await runGraph(db, "wd-tool", manifest, {
      mode: "build", projectRoot: root, stateDir, provider, registry: createRegistry([slowTool(bounded)]), inactivityWatchdogMs: 150,
    });
    return { res, kinds: readRun(db, "wd-tool").map((e) => e.kind) };
  } finally {
    db.close();
  }
}

describe("tool calls and the inactivity watchdog (#257)", () => {
  test("a tool that bounds its own runtime is not killed by the shorter idle limit", async () => {
    const { res, kinds } = await runSlow(true);
    expect(res.status).toBe("succeeded");
    expect(kinds).toContain("tool.result");
    expect(kinds).not.toContain("run.failed");
  });

  test("an unbounded slow tool still trips the watchdog", async () => {
    const { res, kinds } = await runSlow(false);
    expect(res.status).toBe("paused");
    expect(kinds).not.toContain("tool.result");
  });

  test("a tool killed by the watchdog sees its signal aborted, so child processes stop", async () => {
    delete seen.signal;
    await runSlow(false);
    expect(seenAborted()).toBe(true);
  });

  test("a bounded call that outlives its bound is still killed", async () => {
    const rc = { watchdogMs: 50, lastProgressAtMs: Date.now(), lastStreamAtMs: 0, opts: {} } as unknown as RunContext;
    const started = Date.now();
    await expect(runWithInactivityTimeout(rc, "tool(x)", () => sleep(2_000), { idleMs: 200 })).rejects.toThrow("inactivity watchdog");
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(180);
    expect(took).toBeLessThan(1_500);
  });

  test("tools report their own bounds plus grace", () => {
    expect(runCmdTool.maxRunMs?.({ command: "x" })).toBe(600_000);
    expect(runCmdTool.maxRunMs?.({ command: "x", timeoutSeconds: 5 })).toBe(5_000);
    expect(ghTool.maxRunMs?.({ args: ["pr", "list"] })).toBe(60_000);
    expect(toolIdleBound(runCmdTool, { command: "x", timeoutSeconds: 5 })).toEqual({ idleMs: 5_000 + TOOL_BOUND_GRACE_MS });
    expect(toolIdleBound({}, {})).toBeUndefined();
  });
});
