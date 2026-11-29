import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeTask } from "../scripts/live-smoke-report.ts";
import { budgetStatus, budgetWindowStatus, openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, localProfile, OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function makeScratch(name: string) {
  const base = mkdtempSync(join(tmpdir(), `lma-r3d-unknowncost-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

describe("turns with no usage/cost info are recorded as unknown cost", () => {
  test("runGraph with a usage-free provider under maxCostUsd pauses for budget_threshold", async () => {
    const { root, stateDir } = makeScratch("engine");
    const manifest: GraphManifestSpec = {
      id: "no-usage-cost",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "r-1",
      nodes: [
        { id: "r-1", kind: "reason", prompt: "Step 1" },
        { id: "r-2", kind: "reason", prompt: "Step 2" },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "r-1", to: "r-2" },
        { from: "r-2", to: "stop-1" },
      ],
    };
    const db = openLog(":memory:");
    const provider = createStubProvider(
      () => stubTurn({ text: "working", finish: "stop" }),
      { wire: "anthropic", passBack: "omit-as-run" },
    );
    const out = await runGraph(db, "r-nousage", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile: { ...ANTHROPIC, instructionFiles: "off" },
      maxCostUsd: 1,
    });

    const [first] = readRun(db, "r-nousage").filter((e) => e.kind === "model.turn");
    expect(JSON.parse(first!.payload)).toMatchObject({ usageEstimated: true, estimatedCostUsd: null });

    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    db.close();
  });

  test("summarizeTask flags a usage-free run as unknown cost", async () => {
    const { root, stateDir } = makeScratch("report");
    const manifest: GraphManifestSpec = {
      id: "no-usage-report",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "r-1",
      nodes: [
        { id: "r-1", kind: "reason", prompt: "Step 1" },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "r-1", to: "stop-1" }],
    };
    const db = openLog(":memory:");
    const provider = createStubProvider([stubTurn({ text: "ok", finish: "stop" })], {
      wire: "anthropic",
      passBack: "omit-as-run",
    });
    const out = await runGraph(db, "r-report", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile: { ...ANTHROPIC, instructionFiles: "off" },
      maxCostUsd: 1,
    });
    const summary = summarizeTask("t", "r-report", out, db, stateDir, [], () => true);
    expect(summary.costUnknown).toBe(true);
    db.close();
  });

  test("usage with tokens but no price is recorded as unknown cost", async () => {
    const { root, stateDir } = makeScratch("priced");
    const manifest: GraphManifestSpec = {
      id: "unpriced-usage",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "r-1",
      nodes: [
        { id: "r-1", kind: "reason", prompt: "Step 1" },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "r-1", to: "stop-1" }],
    };
    const db = openLog(":memory:");
    const provider = createStubProvider(
      [stubTurn({ text: "ok", finish: "stop", usage: { inputTokens: 50, outputTokens: 10 } })],
      { wire: "anthropic", passBack: "omit-as-run" },
    );
    const out = await runGraph(db, "r-priced", manifest, {
      mode: "build",
      projectRoot: root,
      stateDir,
      provider,
      profile: { ...ANTHROPIC, instructionFiles: "off" },
      maxCostUsd: 1,
    });
    const [turn] = readRun(db, "r-priced").filter((e) => e.kind === "model.turn");
    expect(JSON.parse(turn!.payload)).toMatchObject({ usageEstimated: true, estimatedCostUsd: null });
    expect(out.status).toBe("succeeded");
    db.close();
  });
});

describe("rt3-budget-no-usage", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });

  function setup(name: string) {
    const base = mkdtempSync(join(tmpdir(), `r3b-nousage-${name}-`));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "small.txt"), "ok");
    return {
      db: openLog(":memory:"),
      opts: { mode: "build" as const, projectRoot: root, stateDir },
    };
  }

  const loopManifest: GraphManifestSpec = {
    id: "r3b-no-usage-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      {
        id: "loop-1",
        kind: "loop",
        declaredEffectClass: "read",
        maxIterations: 25,
        terminationCondition: { op: "eq", path: "done", value: true },
      },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };

  test("capped run pauses with cost_unknown when a turn reports no usage", async () => {
    const { db, opts } = setup("capped-no-usage");
    let turn = 0;
    const p = createStubProvider(() => {
      turn++;
      if (turn === 1) return stubTurn({ calls: [{ id: "c1", name: "read_file", args: { path: "small.txt" } }] });
      return stubTurn({ text: "done" });
    });

    const out = await runGraph(db, "capped-no-usage", loopManifest, {
      ...opts,
      maxCostUsd: 0.5,
      provider: p,
      profile: { ...OPENCODE_GO, passBack: "none" },
    });
    expect(out.status).toBe("paused");
    expect(out.pauseReason).toBe("budget_threshold");
    expect(budgetWindowStatus(db, "capped-no-usage").reasons).toContain("cost_unknown");
    expect(readRun(db, "capped-no-usage").filter((e) => e.kind === "budget.exceeded")).toHaveLength(1);
    db.close();
  });

  test("a local profile with no price counts as free and does not pause", async () => {
    const { db, opts } = setup("local-no-usage");
    let turn = 0;
    const p = createStubProvider(() => {
      turn++;
      if (turn === 1) return stubTurn({ calls: [{ id: "c1", name: "read_file", args: { path: "small.txt" } }] });
      return stubTurn({ text: "done" });
    });

    const out = await runGraph(db, "local-no-usage", loopManifest, {
      ...opts,
      maxCostUsd: 0.5,
      provider: p,
      profile: localProfile("http://127.0.0.1:1"),
    });
    expect(out.status).toBe("succeeded");
    const turns = readRun(db, "local-no-usage").filter((e) => e.kind === "model.turn");
    expect(turns.length).toBeGreaterThan(0);
    for (const e of turns) expect(JSON.parse(e.payload)).toMatchObject({ usageEstimated: false, estimatedCostUsd: 0 });
    db.close();
  });
});
