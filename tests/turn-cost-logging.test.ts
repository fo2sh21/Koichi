import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetStatus, openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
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
  const base = join(tmpdir(), `lma-cost-log-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

describe("turn cost logging", () => {
  test("usage.priceUsd number logs that cost and usageEstimated false, overriding providerCostUsd", async () => {
    const { db, opts } = setup("known");
    const provider = createStubProvider([
      stubTurn({
        text: "done",
        usage: { inputTokens: 100, outputTokens: 20, providerCostUsd: 0, priceUsd: 0.01 },
      }),
    ]);
    const out = await runGraph(db, "run-known", buildDirectGraph({ id: "g", prompt: "hi" }), { ...opts, provider });
    expect(out.status).toBe("succeeded");

    const turnEv = readRun(db, "run-known").find((e) => e.kind === "model.turn")!;
    expect(turnEv.cost_usd).toBe(0.01);
    expect(JSON.parse(turnEv.payload)).toMatchObject({
      usageEstimated: false,
      estimatedCostUsd: 0.01,
    });
    expect(budgetStatus(db, "run-known").costUsed).toBeCloseTo(0.01, 12);
    db.close();
  });

  test("usage.priceUsd null logs estimatedCostUsd null, cost_usd null, and usageEstimated true", async () => {
    const { db, opts } = setup("unknown");
    const provider = createStubProvider([
      stubTurn({
        text: "done",
        usage: { inputTokens: 100, outputTokens: 20, providerCostUsd: 0, priceUsd: null },
      }),
    ]);
    const out = await runGraph(db, "run-unknown", buildDirectGraph({ id: "g", prompt: "hi" }), { ...opts, provider });
    expect(out.status).toBe("succeeded");

    const turnEv = readRun(db, "run-unknown").find((e) => e.kind === "model.turn")!;
    expect(turnEv.cost_usd).toBeNull();
    expect(JSON.parse(turnEv.payload)).toMatchObject({
      usageEstimated: true,
      estimatedCostUsd: null,
    });
    expect(budgetStatus(db, "run-unknown").costUsed).toBe(0);
    db.close();
  });

  test("absent usage.priceUsd falls back to providerCostUsd or 0 with usageEstimated false", async () => {
    const { db: db1, opts: opts1 } = setup("legacy-cost");
    const p1 = createStubProvider([
      stubTurn({ text: "done", usage: { inputTokens: 100, outputTokens: 20, providerCostUsd: 0.02 } }),
    ]);
    await runGraph(db1, "run-legacy-cost", buildDirectGraph({ id: "g1", prompt: "hi" }), { ...opts1, provider: p1 });
    const ev1 = readRun(db1, "run-legacy-cost").find((e) => e.kind === "model.turn")!;
    expect(ev1.cost_usd).toBe(0.02);
    expect(JSON.parse(ev1.payload)).toMatchObject({ usageEstimated: false, estimatedCostUsd: 0.02 });
    db1.close();

    const { db: db2, opts: opts2 } = setup("legacy-none");
    const p2 = createStubProvider([stubTurn({ text: "done", usage: { inputTokens: 100, outputTokens: 20 } })]);
    await runGraph(db2, "run-legacy-none", buildDirectGraph({ id: "g2", prompt: "hi" }), { ...opts2, provider: p2 });
    const ev2 = readRun(db2, "run-legacy-none").find((e) => e.kind === "model.turn")!;
    expect(ev2.cost_usd).toBeNull();
    expect(JSON.parse(ev2.payload)).toMatchObject({ usageEstimated: false, estimatedCostUsd: 0 });
    db2.close();
  });
});
