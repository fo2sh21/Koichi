import { describe, test, expect } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { scripted, type ScriptFn } from "./scripted-provider.ts";

const readLoop: GraphManifestSpec = {
  id: "read-loop-direct",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 20, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};
const reader: ScriptFn = async () => ({
  proposals: [{ tool: "read_file", args: { path: "hello.txt" } }],
  stopReason: "continue",
  tokensIn: 10,
  tokensOut: 5,
  estimatedCostUsd: 0.001,
});
const finalH: ScriptFn = async () => ({ finalAnswer: "done", stopReason: "completed", tokensIn: 10, tokensOut: 5, estimatedCostUsd: 0.001 });

async function pausedRun(name: string) {
  const base = join(tmpdir(), `lma-drift-${process.pid}-${name}-${Date.now()}`);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "hello.txt"), "world");
  const db = openLog(":memory:");
  const opts = { mode: "build" as const, projectRoot: root, stateDir };
  const p = await runGraph(db, "r1", readLoop, { ...opts, maxSteps: 5, repeatedCallWarn: 99, repeatedCallPause: 99, provider: scripted(reader) });
  expect(p.status).toBe("paused");
  expect(p.pauseReason).toBe("budget_threshold");
  return { base, root, db, opts };
}

describe("pause snapshot drift via runGraph/resumeGraph", () => {
  test("unchanged, non-relocated run resumes without drift", async () => {
    const t = await pausedRun("clean");
    try {
      const r = await resumeGraph(t.db, "r1", { ...t.opts, budgetGrant: { grantSteps: 3 }, provider: scripted(finalH) });
      expect(r.status).toBe("succeeded");
      expect(readRun(t.db, "r1").some((e) => e.kind === "pause.drift_detected")).toBe(false);
    } finally {
      rmSync(t.base, { recursive: true, force: true });
    }
  });

  test("editing a read file while paused is detected; ackDrift lets it continue", async () => {
    const t = await pausedRun("drift");
    try {
      writeFileSync(join(t.root, "hello.txt"), "changed while paused");
      const r1 = await resumeGraph(t.db, "r1", { ...t.opts, budgetGrant: { grantSteps: 3 }, provider: scripted(finalH) });
      expect(r1.status).not.toBe("succeeded");
      expect(readRun(t.db, "r1").some((e) => e.kind === "pause.drift_detected")).toBe(true);

      const r2 = await resumeGraph(t.db, "r1", { ...t.opts, budgetGrant: { grantSteps: 3 }, ackDrift: true, provider: scripted(finalH) });
      expect(r2.status).toBe("succeeded");
    } finally {
      rmSync(t.base, { recursive: true, force: true });
    }
  });
});
