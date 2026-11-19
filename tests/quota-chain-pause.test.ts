import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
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
  const base = join(tmpdir(), `lma-quota-chain-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "a.txt");
  writeFileSync(join(root, "b.txt"), "b.txt");
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "quota-chain-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      maxIterations: 6,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const readTurn = (path: string) => stubTurn({ calls: [{ name: "read_file", args: { path } }] });

function goWindow(percent: number, fetchedAtMs = 100): QuotaReading {
  return {
    source: "opencode-go",
    fetchedAtMs,
    windows: [{ id: "rolling", percent, resetsAt: null, limited: false, confidence: "reported" }],
  };
}

function dsBalance(amount: number, available = true, fetchedAtMs = 200): QuotaReading {
  return {
    source: "deepseek",
    fetchedAtMs,
    windows: [],
    balances: [{ currency: "USD", amount, available }],
  };
}

function scriptedSources(
  scripts: Record<string, readonly QuotaReading[]>,
): { sources: QuotaGate["sources"]; calls: Record<string, number> } {
  const calls: Record<string, number> = {};
  const sources = Object.entries(scripts).map(([provider, list]) => {
    calls[provider] = 0;
    return {
      provider,
      async read() {
        const idx = calls[provider]!;
        calls[provider] = idx + 1;
        return list[Math.min(idx, list.length - 1)]!;
      },
    };
  });
  return { sources, calls };
}

describe("chain quota pause", () => {
  test("two sources, one exhausted and one healthy -> no pause", async () => {
    const { db, opts } = setup("one-exhausted");
    const provider = createStubProvider([readTurn("a.txt"), stubTurn({ text: "done" })]);
    const { sources, calls } = scriptedSources({
      "opencode-go": [goWindow(98)],
      deepseek: [dsBalance(10)],
    });
    const quota: QuotaGate = { sources, stopAtPercent: 90, minBalance: 1, everyTurns: 10 };
    const out = await runGraph(db, "one-exhausted", loopManifest, { ...opts, provider, quota });
    expect(out.status).toBe("succeeded");
    expect(calls).toEqual({ "opencode-go": 1, deepseek: 1 });
    const readings = readRun(db, "one-exhausted").filter((e) => e.kind === "quota.reading");
    expect(readings).toHaveLength(2);
    expect(readings.map((e) => JSON.parse(e.payload).source)).toEqual(["opencode-go", "deepseek"]);
    db.close();
  });

  test("both sources exhausted -> pauses with both provider-prefixed reasons", async () => {
    const { db, opts } = setup("both-exhausted");
    const provider = createStubProvider([stubTurn({ text: "unreachable" })]);
    const { sources } = scriptedSources({
      "opencode-go": [goWindow(95)],
      deepseek: [dsBalance(0.5)],
    });
    const quota: QuotaGate = { sources, stopAtPercent: 90, minBalance: 1, everyTurns: 10 };
    const out = await runGraph(db, "both-exhausted", loopManifest, { ...opts, provider, quota });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(provider.requests).toHaveLength(0);

    const events = readRun(db, "both-exhausted");
    const exceeded = JSON.parse(events.find((e) => e.kind === "budget.exceeded")!.payload);
    expect(exceeded).toEqual({
      advisory: true,
      reasons: ["opencode-go: quota rolling 95% >= 90%", "deepseek: balance USD 0.5 <= 1"],
      quota: true,
    });
    const paused = JSON.parse(events.find((e) => e.kind === "run.paused")!.payload);
    expect(paused.reasons).toEqual(["opencode-go: quota rolling 95% >= 90%", "deepseek: balance USD 0.5 <= 1"]);
    db.close();
  });

  test("one exhausted and the other erroring -> no pause", async () => {
    const { db, opts } = setup("one-erroring");
    const provider = createStubProvider([readTurn("a.txt"), stubTurn({ text: "done" })]);
    const { sources } = scriptedSources({
      "opencode-go": [goWindow(99)],
      deepseek: [{ source: "deepseek", fetchedAtMs: 200, error: { kind: "network" } }],
    });
    const quota: QuotaGate = { sources, stopAtPercent: 90, minBalance: 0, everyTurns: 10 };
    const out = await runGraph(db, "one-erroring", loopManifest, { ...opts, provider, quota });
    expect(out.status).toBe("succeeded");
    expect(readRun(db, "one-erroring").filter((e) => e.kind === "budget.exceeded")).toHaveLength(0);
    db.close();
  });

  test("a chain provider without a source -> no pause", async () => {
    const { db, opts } = setup("uncovered-chain");
    const provider = createStubProvider([readTurn("a.txt"), stubTurn({ text: "done" })]);
    const { sources } = scriptedSources({
      "opencode-go": [goWindow(99)],
    });
    const quota: QuotaGate = {
      sources,
      chain: ["opencode-go", "local"],
      stopAtPercent: 90,
      minBalance: 0,
      everyTurns: 10,
    };
    const out = await runGraph(db, "uncovered-chain", loopManifest, { ...opts, provider, quota });
    expect(out.status).toBe("succeeded");
    expect(readRun(db, "uncovered-chain").filter((e) => e.kind === "quota.reading")).toHaveLength(1);
    expect(readRun(db, "uncovered-chain").filter((e) => e.kind === "budget.exceeded")).toHaveLength(0);
    db.close();
  });

  test("balance at or below minBalance or unavailable counts as exhausted", async () => {
    const { db, opts } = setup("min-balance");
    const provider = createStubProvider([readTurn("a.txt"), stubTurn({ text: "unreachable" })]);
    const { sources } = scriptedSources({
      deepseek: [dsBalance(2.01), dsBalance(2.0)],
    });
    const quota: QuotaGate = { sources, stopAtPercent: 90, minBalance: 2, everyTurns: 1 };
    const out = await runGraph(db, "min-balance", loopManifest, { ...opts, provider, quota });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(provider.requests).toHaveLength(1);
    db.close();

    const { db: db2, opts: opts2 } = setup("unavailable-balance");
    const p2 = createStubProvider([stubTurn({ text: "unreachable" })]);
    const { sources: s2 } = scriptedSources({
      deepseek: [dsBalance(50, false)],
    });
    const q2: QuotaGate = { sources: s2, stopAtPercent: 90, minBalance: 0, everyTurns: 1 };
    const out2 = await runGraph(db2, "unavailable-balance", loopManifest, { ...opts2, provider: p2, quota: q2 });
    expect(out2.status).toBe("paused");
    expect(out2.pauseReason).toBe("budget_threshold");
    db2.close();
  });

  test("no_plan and auth stop reading that source only and count as not exhausted", async () => {
    const { db, opts } = setup("stop-one-source");
    const provider = createStubProvider([readTurn("a.txt"), readTurn("b.txt"), stubTurn({ text: "done" })]);
    const { sources, calls } = scriptedSources({
      "opencode-go": [{ source: "opencode-go", fetchedAtMs: 100, error: { kind: "no_plan" } }, goWindow(99)],
      deepseek: [dsBalance(0), dsBalance(0)],
    });
    const quota: QuotaGate = { sources, stopAtPercent: 90, minBalance: 0, everyTurns: 1 };
    const out = await runGraph(db, "stop-one-source", loopManifest, { ...opts, provider, quota });
    expect(out.status).toBe("succeeded");
    expect(calls["opencode-go"]).toBe(1);
    expect(calls["deepseek"]).toBe(3);
    db.close();
  });
});
