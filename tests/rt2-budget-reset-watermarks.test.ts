import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetWindowStatus, openLog } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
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
  const base = mkdtempSync(join(tmpdir(), `rt2-budget-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  writeFileSync(join(root, "b.txt"), "beta");
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "rt2-budget-reset-loop",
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

describe("budget reset preserves ungranted pause watermarks", () => {
  test("granting only steps after an unknown-cost turn does not clear cost_unknown on maxCostUsd", async () => {
    const { db, opts } = setup("unknown-cost-bypass");
    const p1 = createStubProvider([
      stubTurn({
        calls: [{ name: "read_file", args: { path: "a.txt" } }],
        usage: { inputTokens: 100, outputTokens: 20, priceUsd: null },
      }),
    ]);

    const first = await runGraph(db, "r-unknown-bypass", loopManifest, {
      ...opts,
      maxSteps: 1,
      maxCostUsd: 1.0,
      provider: p1,
    });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("budget_threshold");
    expect(budgetWindowStatus(db, "r-unknown-bypass").reasons).toContain("cost_unknown");

    const p2 = createStubProvider([
      stubTurn({ text: "done", usage: { inputTokens: 50, outputTokens: 10, priceUsd: 0.01 } }),
    ]);
    const second = await resumeGraph(db, "r-unknown-bypass", {
      ...opts,
      budgetGrant: { grantSteps: 5 },
      provider: p2,
    });

    expect(second.status).toBe("paused");
    expect(second.pauseReason).toBe("budget_threshold");
    expect(p2.requests).toHaveLength(0);
    db.close();
  });

  test("resuming a cost wrap_up_completed pause without grantCostUsd keeps watch_seq and blocks extra turns", async () => {
    const { db, opts } = setup("wrap-up-bypass");
    const p1 = createStubProvider([
      stubTurn({
        calls: [{ name: "read_file", args: { path: "a.txt" } }],
        usage: { inputTokens: 100, outputTokens: 20, priceUsd: 0.85 },
      }),
      stubTurn({
        calls: [{ name: "read_file", args: { path: "b.txt" } }],
        usage: { inputTokens: 100, outputTokens: 20, priceUsd: 0.05 },
      }),
    ]);

    const first = await runGraph(db, "r-wrapup-bypass", loopManifest, {
      ...opts,
      maxCostUsd: 1.0,
      provider: p1,
    });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("budget_threshold");
    expect(budgetWindowStatus(db, "r-wrapup-bypass").wrapUpTurnUsed).toBe(true);

    const p2 = createStubProvider([
      stubTurn({ text: "done", usage: { inputTokens: 50, outputTokens: 10, priceUsd: 0.01 } }),
    ]);
    const second = await resumeGraph(db, "r-wrapup-bypass", {
      ...opts,
      provider: p2,
    });

    expect(second.status).toBe("paused");
    expect(second.pauseReason).toBe("budget_threshold");
    expect(p2.requests).toHaveLength(0);
    db.close();
  });
});
