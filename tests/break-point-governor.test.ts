import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import type { CodeGraphConfig } from "../src/config/code-graph-config.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import type { GovernorSettings } from "../src/context/governor.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { checkGovernor } from "../src/graph/engine/governor-check.ts";
import { sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { localProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function spec(): GraphManifestSpec {
  return {
    id: "break-point-governor-loop",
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
}

const SETTINGS = { reminderTokens: 2000, effectiveWindow: 10000 } satisfies GovernorSettings;

function setup(runId: string, graph?: CodeGraphConfig): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-bp-gov-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, runId);
  const manifest = spec();
  const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    runId,
    manifest,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: {
      currentNodeId: null,
      frames: [],
      stateEntries: [],
      observations: [],
      trackedPaths: [],
      consecutiveFailures: 0,
      callHistory: [],
      repairCounts: [],
      pendingProposal: null,
    },
  };
  const opts: GraphExecutorOptions = {
    mode: "build",
    projectRoot: root,
    stateDir,
    profile: localProfile("http://localhost:1", { governor: SETTINGS, instructionFiles: "off" }),
    codeGraph: effectiveCodeGraph(graph, undefined),
  };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

async function driveUsage(rc: RunContext, inputTokens: number, proposalCount: number): Promise<void> {
  const provider = createStubProvider([stubTurn({ text: "working", usage: { inputTokens, outputTokens: 0 } })]);
  const sent = await sendModelTurn(rc, provider, "loop-1", "do the thing", AbortSignal.timeout(30000));
  sent.record({ nodeId: "loop-1", proposalCount, stopReason: "continue", usageEstimated: false }, { actor: "model" });
}

function kinds(db: ReturnType<typeof openLog>, runId: string, kind: string): Record<string, unknown>[] {
  return readRun(db, runId)
    .filter((e) => e.kind === kind)
    .map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

function freshRc(db: ReturnType<typeof openLog>, rc: RunContext): RunContext {
  return new RunContext(db, rc.desugared, rc.persisted, rc.opts, {}, new Set(), Date.now());
}

describe("break-point governor", () => {
  test("pending 2 with no boundary defers and logs one deferred event", async () => {
    const { db, rc } = setup("bp-defer", { breakPoints: true });
    try {
      await driveUsage(rc, 5000, 1);
      const first = checkGovernor(rc);
      expect(first.level).toBe(2);
      expect(first.compactLevel).toBe(0);
      expect(kinds(db, "bp-defer", "governor.deferred")).toEqual([{ tokens: 5000, soonTokens: 4500, capTokens: 5500 }]);

      const second = checkGovernor(rc);
      expect(second.compactLevel).toBe(0);
      expect(kinds(db, "bp-defer", "governor.deferred")).toHaveLength(1);
      expect(kinds(db, "bp-defer", "governor.break_point")).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a verifier.passed boundary compacts with a break_point", async () => {
    const { db, rc } = setup("bp-boundary", { breakPoints: true });
    try {
      await driveUsage(rc, 5000, 1);
      expect(checkGovernor(rc).compactLevel).toBe(0);
      const passed = appendEvent(db, "bp-boundary", "verifier.passed", { ok: true }, { actor: "kernel" });
      const check = checkGovernor(rc);
      expect(check.compactLevel).toBe(2);
      expect(kinds(db, "bp-boundary", "governor.break_point")).toEqual([
        { tokens: 5000, boundary: "verifier.passed", boundarySeq: passed.seq },
      ]);
    } finally {
      db.close();
    }
  });

  test("tokens at the cap compact with boundary cap", async () => {
    const { db, rc } = setup("bp-cap", { breakPoints: true });
    try {
      await driveUsage(rc, 5000, 1);
      expect(checkGovernor(rc).compactLevel).toBe(0);
      await driveUsage(rc, 6000, 1);
      const check = checkGovernor(rc);
      expect(check.tokens).toBe(6000);
      expect(check.compactLevel).toBe(2);
      expect(kinds(db, "bp-cap", "governor.break_point")).toEqual([{ tokens: 6000, boundary: "cap" }]);
    } finally {
      db.close();
    }
  });

  test("level 3 is never deferred", async () => {
    const { db, rc } = setup("bp-l3", { breakPoints: true });
    try {
      await driveUsage(rc, 9000, 1);
      const check = checkGovernor(rc);
      expect(check.level).toBe(3);
      expect(check.compactLevel).toBe(3);
      expect(kinds(db, "bp-l3", "governor.deferred")).toEqual([]);
      expect(kinds(db, "bp-l3", "governor.break_point")).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a resumed run over the same log makes the same decision", async () => {
    const { db, rc } = setup("bp-resume", { breakPoints: true });
    try {
      await driveUsage(rc, 5000, 1);
      expect(checkGovernor(rc).compactLevel).toBe(0);
      const resumed = freshRc(db, rc);
      const check = checkGovernor(resumed);
      expect(check.level).toBe(2);
      expect(check.compactLevel).toBe(0);
      expect(kinds(db, "bp-resume", "governor.deferred")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("a boundary inside the crossing turn compacts at the first check", async () => {
    const { db, rc } = setup("bp-turn-boundary", { breakPoints: true });
    try {
      await driveUsage(rc, 5000, 1);
      appendEvent(db, "bp-turn-boundary", "checkpoint.created", { label: "node-step-2" }, { actor: "kernel" });
      const check = checkGovernor(rc);
      expect(check.level).toBe(2);
      expect(check.compactLevel).toBe(2);
      expect(kinds(db, "bp-turn-boundary", "governor.deferred")).toEqual([]);
      expect(kinds(db, "bp-turn-boundary", "governor.break_point")).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a POST_EXEC checkpoint after the deferral does not end it", async () => {
    const { db, rc } = setup("bp-post-exec", { breakPoints: true });
    try {
      await driveUsage(rc, 5000, 1);
      expect(checkGovernor(rc).compactLevel).toBe(0);
      appendEvent(db, "bp-post-exec", "checkpoint.created", { label: "POST_EXEC" }, { actor: "kernel" });
      const check = checkGovernor(rc);
      expect(check.compactLevel).toBe(0);
      expect(kinds(db, "bp-post-exec", "governor.break_point")).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a boundary from before the last compaction does not count", async () => {
    const { db, rc } = setup("bp-old-boundary", { breakPoints: true });
    try {
      appendEvent(db, "bp-old-boundary", "verifier.passed", { ok: true }, { actor: "kernel" });
      appendEvent(db, "bp-old-boundary", "governor.compacted", { level: 2 }, { actor: "kernel" });
      await driveUsage(rc, 5000, 1);
      const check = checkGovernor(rc);
      expect(check.level).toBe(2);
      expect(check.compactLevel).toBe(0);
      expect(kinds(db, "bp-old-boundary", "governor.deferred")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("flag off compacts at once and logs nothing new", async () => {    const { db, rc } = setup("bp-off", {});
    try {
      expect("breakPoints" in rc.opts.codeGraph!).toBe(false);
      await driveUsage(rc, 5000, 1);
      const check = checkGovernor(rc);
      expect(check.level).toBe(2);
      expect(check.compactLevel).toBe(2);
      expect(kinds(db, "bp-off", "governor.deferred")).toEqual([]);
      expect(kinds(db, "bp-off", "governor.break_point")).toEqual([]);
    } finally {
      db.close();
    }
  });
});
