import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { QuotaGate, QuotaReading } from "../src/providers/quota-types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = mkdtempSync(join(tmpdir(), `rt1-budget-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "budget-bypass-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      maxIterations: 10,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

describe("budget reset bypasses ungranted caps", () => {
  test("granting steps after a step pause keeps baseCostUsd and enforces maxCostUsd", async () => {
    const { db, opts } = setup("steps-and-cost");
    const callTurn = stubTurn({
      calls: [{ name: "read_file", args: { path: "a.txt" } }],
      usage: { inputTokens: 100, outputTokens: 20, priceUsd: 0.45 },
    });
    const p1 = createStubProvider([callTurn, callTurn]);
    const first = await runGraph(db, "r-cost-bypass", loopManifest, {
      ...opts,
      maxSteps: 2,
      maxCostUsd: 1.0,
      provider: p1,
    });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("budget_threshold");

    const p2 = createStubProvider([
      callTurn,
      callTurn,
      stubTurn({ text: "done", usage: { inputTokens: 100, outputTokens: 20, priceUsd: 0.01 } }),
    ]);
    const second = await resumeGraph(db, "r-cost-bypass", {
      ...opts,
      budgetGrant: { grantSteps: 2 },
      provider: p2,
    });
    expect(second.status).toBe("paused");
    expect(p2.requests).toHaveLength(1);
    db.close();
  });

  test("resuming from a quota pause without a cost grant keeps baseCostUsd and enforces maxCostUsd", async () => {
    const { db, opts } = setup("quota-and-cost");
    const callTurn = stubTurn({
      calls: [{ name: "read_file", args: { path: "a.txt" } }],
      usage: { inputTokens: 100, outputTokens: 20, priceUsd: 0.9 },
    });
    const readings: QuotaReading[] = [
      { source: "opencode-go", fetchedAtMs: 1, windows: [{ id: "rolling", percent: 10, resetsAt: null, limited: false, confidence: "reported" }] },
      { source: "opencode-go", fetchedAtMs: 2, windows: [{ id: "rolling", percent: 99, resetsAt: null, limited: false, confidence: "reported" }] },
    ];
    let idx = 0;
    const gate: QuotaGate = {
      stopAtPercent: 95,
      minBalance: 0,
      everyTurns: 1,
      sources: [{ provider: "opencode-go", async read() { return readings[Math.min(idx++, readings.length - 1)]!; } }],
    };

    const p1 = createStubProvider([callTurn]);
    const first = await runGraph(db, "r-quota-cost", loopManifest, {
      ...opts,
      maxCostUsd: 1.0,
      provider: p1,
      quota: gate,
    });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("budget_threshold");

    const healthyGate: QuotaGate = {
      stopAtPercent: 95,
      minBalance: 0,
      everyTurns: 1,
      sources: [{ provider: "opencode-go", async read() { return readings[0]!; } }],
    };
    const p2 = createStubProvider([
      stubTurn({
        calls: [{ name: "read_file", args: { path: "a.txt" } }],
        usage: { inputTokens: 100, outputTokens: 20, priceUsd: 0.5 },
      }),
      stubTurn({ text: "should not run: $1.40 spent against $1.00 maxCostUsd" }),
    ]);
    const second = await resumeGraph(db, "r-quota-cost", {
      ...opts,
      provider: p2,
      quota: healthyGate,
    });
    expect(second.status).toBe("paused");
    expect(second.pauseReason).toBe("budget_threshold");
    db.close();
  });
});
