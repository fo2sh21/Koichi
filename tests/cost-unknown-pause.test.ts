import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetWindowStatus, openLog, readRun } from "../src/core/event-log.ts";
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
  const base = join(tmpdir(), `lma-cost-pause-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "alpha");
  writeFileSync(join(root, "b.txt"), "beta");
  writeFileSync(join(root, "c.txt"), "gamma");
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "cost-unknown-loop",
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

const readTurn = (path: string, priceUsd: number | null) =>
  stubTurn({
    calls: [{ name: "read_file", args: { path } }],
    usage: { inputTokens: 100, outputTokens: 20, priceUsd },
  });

describe("cost_unknown budget pause", () => {
  test("capped run pauses with cost_unknown in reasons on an unknown-cost turn", async () => {
    const { db, opts } = setup("capped-unknown");
    const provider = createStubProvider([readTurn("a.txt", null), stubTurn({ text: "done" })]);
    const out = await runGraph(db, "capped-unknown", loopManifest, {
      ...opts,
      maxCostUsd: 1.0,
      provider,
    });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(provider.requests).toHaveLength(1);

    const events = readRun(db, "capped-unknown");
    const exceeded = events.find((e) => e.kind === "budget.exceeded")!;
    expect(JSON.parse(exceeded.payload).reasons).toContain("cost_unknown");
    const paused = events.find((e) => e.kind === "run.paused")!;
    expect(JSON.parse(paused.payload).reasons).toContain("cost_unknown");
    expect(budgetWindowStatus(db, "capped-unknown").reasons).toContain("cost_unknown");
    db.close();
  });

  test("uncapped run with unknown-cost turns completes without pausing", async () => {
    const { db, opts } = setup("uncapped");
    const provider = createStubProvider([
      readTurn("a.txt", null),
      readTurn("b.txt", null),
      stubTurn({ text: "done", usage: { inputTokens: 50, outputTokens: 10, priceUsd: null } }),
    ]);
    const out = await runGraph(db, "uncapped", loopManifest, {
      ...opts,
      maxSteps: 10,
      provider,
    });
    expect(out.status).toBe("succeeded");
    expect(provider.requests).toHaveLength(3);
    expect(budgetWindowStatus(db, "uncapped").reasons).toEqual([]);
    db.close();
  });

  test("resume with a budget grant clears cost_unknown until the next unknown turn", async () => {
    const { db, opts } = setup("resume-grant");
    const p1 = createStubProvider([readTurn("a.txt", null)]);
    const first = await runGraph(db, "resume-grant", loopManifest, {
      ...opts,
      maxCostUsd: 1.0,
      provider: p1,
    });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("budget_threshold");

    const p2 = createStubProvider([readTurn("b.txt", 0.05), readTurn("c.txt", null)]);
    const second = await resumeGraph(db, "resume-grant", {
      ...opts,
      budgetGrant: { grantCostUsd: 1.0 },
      provider: p2,
    });
    expect(second.status).toBe("paused");
    expect(second.pauseReason).toBe("budget_threshold");
    expect(p2.requests).toHaveLength(2);
    const exceededEvents = readRun(db, "resume-grant").filter((e) => e.kind === "budget.exceeded");
    expect(exceededEvents).toHaveLength(2);
    expect(JSON.parse(exceededEvents[1]!.payload).reasons).toContain("cost_unknown");

    const p3 = createStubProvider([stubTurn({ text: "finished", usage: { inputTokens: 10, outputTokens: 5, priceUsd: 0.01 } })]);
    const third = await resumeGraph(db, "resume-grant", {
      ...opts,
      budgetGrant: { grantCostUsd: 1.0 },
      provider: p3,
    });
    expect(third.status).toBe("succeeded");
    expect(third.state.finalAnswer).toBe("finished");
    db.close();
  });

  test("known-cost capped run behaves as today without cost_unknown", async () => {
    const { db, opts } = setup("known-capped");
    const provider = createStubProvider([
      readTurn("a.txt", 0.4),
      readTurn("b.txt", 0.6),
      stubTurn({ text: "unreachable" }),
    ]);
    const out = await runGraph(db, "known-capped", loopManifest, {
      ...opts,
      maxCostUsd: 1.0,
      provider,
    });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(provider.requests).toHaveLength(2);
    const exceeded = readRun(db, "known-capped").find((e) => e.kind === "budget.exceeded")!;
    const reasons = JSON.parse(exceeded.payload).reasons as string[];
    expect(reasons).not.toContain("cost_unknown");
    expect(reasons.some((r) => r.startsWith("estimated_cost"))).toBe(true);
    db.close();
  });

  test("notifyOnly records cost_unknown in reasons without pausing", async () => {
    const { db, opts } = setup("notify-only");
    const provider = createStubProvider([
      readTurn("a.txt", null),
      stubTurn({ text: "done", usage: { inputTokens: 50, outputTokens: 10, priceUsd: null } }),
    ]);
    const out = await runGraph(db, "notify-only", loopManifest, {
      ...opts,
      maxCostUsd: 1.0,
      notifyOnly: true,
      provider,
    });
    expect(out.status).toBe("succeeded");
    expect(provider.requests).toHaveLength(2);
    const win = budgetWindowStatus(db, "notify-only", { notifyOnly: true });
    expect(win.reasons).toContain("cost_unknown");
    expect(win.exceeded).toBe(true);
    expect(win.shouldPause).toBe(false);
    db.close();
  });
});
