import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { QuotaGate, QuotaReading } from "../src/providers/quota-types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { Usage } from "../src/providers/types.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(name: string) {
  const base = join(tmpdir(), `lma-quota-pause-${process.pid}-${name}-${Date.now()}`);
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  for (const file of ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "f.txt"]) {
    writeFileSync(join(root, file), file);
  }
  return {
    db: openLog(":memory:"),
    opts: { mode: "build" as const, projectRoot: root, stateDir },
  };
}

const loopManifest: GraphManifestSpec = {
  id: "quota-pause-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: "read",
      maxIterations: 12,
      terminationCondition: { op: "eq", path: "done", value: true },
    },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const readTurn = (path: string, usage?: Partial<Usage>) =>
  stubTurn({
    calls: [{ name: "read_file", args: { path } }],
    usage: { inputTokens: 100, outputTokens: 20, ...usage },
  });

function okReading(percent: number, opts?: { id?: string; limited?: boolean; fetchedAtMs?: number }): QuotaReading {
  return {
    source: "opencode-go",
    fetchedAtMs: opts?.fetchedAtMs ?? 1000,
    windows: [
      {
        id: opts?.id ?? "rolling",
        percent,
        resetsAt: null,
        limited: opts?.limited ?? false,
        confidence: "reported",
      },
    ],
  };
}

function fakeGate(readings: readonly QuotaReading[], stopAtPercent: number, everyTurns: number): QuotaGate & { calls: number } {
  let idx = 0;
  const gate: QuotaGate & { calls: number } = {
    calls: 0,
    stopAtPercent,
    minBalance: 0,
    everyTurns,
    sources: [
      {
        provider: "opencode-go",
        async read() {
          gate.calls++;
          const r = readings[Math.min(idx, readings.length - 1)];
          idx++;
          if (!r) throw new Error("fakeGate has no scripted reading");
          return r;
        },
      },
    ],
  };
  return gate;
}

describe("quota pause", () => {
  test("no gate emits no quota.reading events", async () => {
    const { db, opts } = setup("no-gate");
    const provider = createStubProvider([readTurn("a.txt"), stubTurn({ text: "done" })]);
    const out = await runGraph(db, "no-gate", loopManifest, { ...opts, provider });
    expect(out.status).toBe("succeeded");
    expect(readRun(db, "no-gate").filter((e) => e.kind === "quota.reading")).toHaveLength(0);
    db.close();
  });

  test("reads on the first turn, then every N turns", async () => {
    const { db, opts } = setup("cadence");
    const provider = createStubProvider([
      readTurn("a.txt"),
      readTurn("b.txt"),
      readTurn("c.txt"),
      readTurn("d.txt"),
      readTurn("e.txt"),
      readTurn("f.txt"),
      stubTurn({ text: "done" }),
    ]);
    const gate = fakeGate(
      [
        okReading(10, { fetchedAtMs: 1 }),
        okReading(20, { fetchedAtMs: 2 }),
        okReading(30, { fetchedAtMs: 3 }),
      ],
      90,
      3,
    );
    const out = await runGraph(db, "cadence", loopManifest, { ...opts, provider, quota: gate });
    expect(out.status).toBe("succeeded");
    expect(provider.requests).toHaveLength(7);
    expect(gate.calls).toBe(3);

    const events = readRun(db, "cadence");
    const readings = events.filter((e) => e.kind === "quota.reading");
    expect(readings).toHaveLength(3);
    expect(readings.every((e) => e.actor === "kernel")).toBe(true);
    expect(readings.map((e) => JSON.parse(e.payload).fetchedAtMs)).toEqual([1, 2, 3]);
    db.close();
  });

  test("a rate-limited window pauses with budget_threshold and the reason", async () => {
    const { db, opts } = setup("rate-limited-win");
    const provider = createStubProvider([stubTurn({ text: "unreachable" })]);
    const gate = fakeGate([okReading(40, { id: "weekly", limited: true })], 90, 5);
    const out = await runGraph(db, "rate-limited-win", loopManifest, { ...opts, provider, quota: gate });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(provider.requests).toHaveLength(0);

    const events = readRun(db, "rate-limited-win");
    const exceeded = events.find((e) => e.kind === "budget.exceeded")!;
    expect(JSON.parse(exceeded.payload)).toEqual({
      advisory: true,
      reasons: ["quota weekly rate-limited"],
      quota: true,
    });
    const paused = events.find((e) => e.kind === "run.paused")!;
    expect(JSON.parse(paused.payload).reasons).toEqual(["quota weekly rate-limited"]);
    expect(JSON.parse(paused.payload).summary).toContain("Paused at quota:");
    db.close();
  });

  test("percent at the cap pauses, and one below does not", async () => {
    const { db, opts } = setup("cap-edge");
    const provider = createStubProvider([readTurn("a.txt"), stubTurn({ text: "unreachable" })]);
    const gate = fakeGate([okReading(89), okReading(90)], 90, 1);
    const out = await runGraph(db, "cap-edge", loopManifest, { ...opts, provider, quota: gate });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(provider.requests).toHaveLength(1);
    expect(gate.calls).toBe(2);

    const events = readRun(db, "cap-edge");
    expect(events.filter((e) => e.kind === "quota.reading")).toHaveLength(2);
    const exceeded = events.find((e) => e.kind === "budget.exceeded")!;
    expect(JSON.parse(exceeded.payload)).toEqual({
      advisory: true,
      reasons: ["quota rolling 90% >= 90%"],
      quota: true,
    });
    db.close();
  });

  test("billingSource change forces a read on the next turn while missing values do not", async () => {
    const { db, opts } = setup("billing-source");
    const provider = createStubProvider([
      readTurn("a.txt", { billingSource: "go" }),
      readTurn("b.txt"),
      readTurn("c.txt", { billingSource: "go" }),
      readTurn("d.txt", { billingSource: "balance" }),
      stubTurn({ text: "unreachable" }),
    ]);
    const gate = fakeGate([okReading(30, { fetchedAtMs: 1 }), okReading(95, { fetchedAtMs: 2 })], 90, 10);
    const out = await runGraph(db, "billing-source", loopManifest, { ...opts, provider, quota: gate });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(provider.requests).toHaveLength(4);
    expect(gate.calls).toBe(2);
    db.close();
  });

  test("rate_limited provider error forces a read on the next turn", async () => {
    const { db, opts } = setup("provider-rate-limit");
    const provider = createStubProvider([
      readTurn("a.txt"),
      [{ type: "error", kind: "rate_limited", message: "429", fallbackEligible: true, attempts: 1 }],
      readTurn("b.txt"),
      stubTurn({ text: "unreachable" }),
    ]);
    const gate = fakeGate([okReading(10, { fetchedAtMs: 1 }), okReading(96, { fetchedAtMs: 2 })], 90, 10);
    const out = await runGraph(db, "provider-rate-limit", loopManifest, { ...opts, provider, quota: gate });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(provider.requests).toHaveLength(3);
    expect(gate.calls).toBe(2);
    db.close();
  });

  test("no_plan logs once, stops reading, and does not pause", async () => {
    const { db, opts } = setup("no-plan");
    const provider = createStubProvider([readTurn("a.txt"), readTurn("b.txt"), stubTurn({ text: "done" })]);
    const errReading: QuotaReading = { source: "opencode-go", fetchedAtMs: 100, error: { kind: "no_plan" } };
    const gate = fakeGate([errReading, okReading(99)], 90, 1);
    const out = await runGraph(db, "no-plan", loopManifest, { ...opts, provider, quota: gate });
    expect(out.status).toBe("succeeded");
    expect(gate.calls).toBe(1);
    const readings = readRun(db, "no-plan").filter((e) => e.kind === "quota.reading");
    expect(readings).toHaveLength(1);
    expect(JSON.parse(readings[0]!.payload)).toEqual(errReading);
    db.close();
  });

  test("auth logs once, stops reading, and does not pause", async () => {
    const { db, opts } = setup("auth-err");
    const provider = createStubProvider([readTurn("a.txt"), stubTurn({ text: "done" })]);
    const errReading: QuotaReading = { source: "opencode-go", fetchedAtMs: 200, error: { kind: "auth" } };
    const gate = fakeGate([errReading, okReading(99)], 90, 1);
    const out = await runGraph(db, "auth-err", loopManifest, { ...opts, provider, quota: gate });
    expect(out.status).toBe("succeeded");
    expect(gate.calls).toBe(1);
    expect(readRun(db, "auth-err").filter((e) => e.kind === "quota.reading")).toHaveLength(1);
    db.close();
  });

  test("network error logs and continues, reading again at the next scheduled read", async () => {
    const { db, opts } = setup("network-err");
    const provider = createStubProvider([
      readTurn("a.txt"),
      readTurn("b.txt"),
      readTurn("c.txt"),
      stubTurn({ text: "done" }),
    ]);
    const netReading: QuotaReading = { source: "opencode-go", fetchedAtMs: 300, error: { kind: "network" } };
    const gate = fakeGate([netReading, okReading(40, { fetchedAtMs: 400 })], 90, 2);
    const out = await runGraph(db, "network-err", loopManifest, { ...opts, provider, quota: gate });
    expect(out.status).toBe("succeeded");
    expect(gate.calls).toBe(2);
    const readings = readRun(db, "network-err").filter((e) => e.kind === "quota.reading");
    expect(readings).toHaveLength(2);
    expect(JSON.parse(readings[0]!.payload)).toEqual(netReading);
    expect(JSON.parse(readings[1]!.payload).fetchedAtMs).toBe(400);
    db.close();
  });

  test("resumed while still over cap pauses again; resumed after window drops continues", async () => {
    const { db, opts } = setup("resume-flow");
    const p1 = createStubProvider([readTurn("a.txt"), stubTurn({ text: "unreachable" })]);
    const g1 = fakeGate([okReading(50), okReading(95)], 90, 1);
    const first = await runGraph(db, "resume-flow", loopManifest, { ...opts, provider: p1, quota: g1 });
    expect(first.status).toBe("paused");
    expect(first.pauseReason).toBe("budget_threshold");
    expect(p1.requests).toHaveLength(1);

    const p2 = createStubProvider([stubTurn({ text: "unreachable" })]);
    const g2 = fakeGate([okReading(92)], 90, 5);
    const second = await resumeGraph(db, "resume-flow", { ...opts, provider: p2, quota: g2 });
    expect(second.status).toBe("paused");
    expect(second.pauseReason).toBe("budget_threshold");
    expect(g2.calls).toBe(1);
    expect(p2.requests).toHaveLength(0);

    const p3 = createStubProvider([stubTurn({ text: "finished" })]);
    const g3 = fakeGate([okReading(45)], 90, 5);
    const third = await resumeGraph(db, "resume-flow", { ...opts, provider: p3, quota: g3 });
    expect(third.status).toBe("succeeded");
    expect(third.state.finalAnswer).toBe("finished");
    expect(g3.calls).toBe(1);
    expect(p3.requests).toHaveLength(1);

    const events = readRun(db, "resume-flow");
    expect(events.filter((e) => e.kind === "quota.reading")).toHaveLength(4);
    expect(events.filter((e) => e.kind === "budget.exceeded")).toHaveLength(2);
    db.close();
  });
});
