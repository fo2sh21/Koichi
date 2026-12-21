import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import {
  checkGovernor,
  firedLevelFromLog,
  governorTokens,
  resetGovernorStretch,
} from "../src/graph/engine/governor-check.ts";
import { appendToolResult, applyRewrite, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import type { TranscriptItem } from "../src/core/transcript.ts";
import type { GovernorSettings } from "../src/context/governor.ts";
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
    id: "governor-check-loop",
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

const SMALL = { reminderTokens: 2000, effectiveWindow: 10000 } satisfies GovernorSettings;

function setup(runId: string, governor: GovernorSettings = SMALL): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-gov-check-"));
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
    profile: localProfile("http://localhost:1", { governor, instructionFiles: "off" }),
  };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

async function driveTurn(rc: RunContext, prompt: string | undefined, toolSizes: number[] = []): Promise<void> {
  const provider = createStubProvider([
    stubTurn({
      text: "working",
      ...(toolSizes.length > 0 ? { calls: toolSizes.map((_, i) => ({ id: `t-${i}`, name: "read_file", args: { path: "f" } })) } : {}),
      usage: { inputTokens: 100, outputTokens: 10 },
    }),
  ]);
  const sent = await sendModelTurn(rc, provider, "loop-1", prompt, AbortSignal.timeout(30000));
  sent.record(
    {
      nodeId: "loop-1",
      proposalCount: sent.turn.proposals.length,
      stopReason: sent.turn.stopReason,
      usageEstimated: false,
      estimatedCostUsd: 0,
    },
    { actor: "model" },
  );
  if (toolSizes.length > 0) {
    const items: TranscriptItem[] = [];
    toolSizes.forEach((n, i) => items.push(...appendToolResult(rc, `t-${i}`, true, "x".repeat(n))));
    noteAppended(rc, items);
  }
}

function levelEvents(db: ReturnType<typeof openLog>, runId: string): { level: unknown }[] {
  return readRun(db, runId)
    .filter((e) => e.kind === "governor.level")
    .map((e) => JSON.parse(e.payload) as { level: unknown });
}

function freshRc(db: ReturnType<typeof openLog>, rc: RunContext): RunContext {
  return new RunContext(db, rc.desugared, rc.persisted, rc.opts, {}, new Set(), Date.now());
}

describe("governor level checks", () => {
  test("below every trigger nothing fires", async () => {
    const { db, rc } = setup("gov-below");
    try {
      await driveTurn(rc, "do the thing");
      const check = checkGovernor(rc);
      expect(check.level).toBe(0);
      expect(check.compactLevel).toBe(0);
      expect(check.fired).toBeUndefined();
      expect(levelEvents(db, "gov-below")).toEqual([]);
      expect(rc.pendingNotes).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("level 1 fires once, notes, and compacts after a tool-free turn", async () => {
    const { db, rc } = setup("gov-l1");
    try {
      await driveTurn(rc, "do the thing", [7000]);
      const first = checkGovernor(rc);
      expect(first.level).toBe(1);
      expect(first.fired).toBe("remind");
      expect(first.compactLevel).toBe(0);
      expect(levelEvents(db, "gov-l1").map((e) => e.level)).toEqual([1]);
      expect(rc.pendingNotes).toHaveLength(1);
      expect((rc.pendingNotes[0]!.item as { text: string }).text).toBe(
        "This conversation is past 2k tokens, where models work less reliably. Finish the current plan step; the harness will then replace the conversation so far with a summary.",
      );

      const second = checkGovernor(rc);
      expect(second.level).toBe(1);
      expect(second.fired).toBeUndefined();
      expect(second.compactLevel).toBe(0);
      expect(levelEvents(db, "gov-l1")).toHaveLength(1);

      await driveTurn(rc, undefined);
      rc.stepEnded = true;
      const third = checkGovernor(rc);
      expect(third.fired).toBeUndefined();
      expect(third.compactLevel).toBe(1);
      expect(levelEvents(db, "gov-l1")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("levels 2 and 3 each fire once", async () => {
    const { db, rc } = setup("gov-l23");
    try {
      await driveTurn(rc, "do the thing", [7000, 7000]);
      const soon = checkGovernor(rc);
      expect(soon.level).toBe(2);
      expect(soon.fired).toBe("compact_soon");
      expect(soon.compactLevel).toBe(2);
      expect(rc.pendingNotes).toEqual([]);

      await driveTurn(rc, undefined, [7000, 7000, 7000, 7000]);
      const now = checkGovernor(rc);
      expect(now.level).toBe(3);
      expect(now.fired).toBe("compact_now");
      expect(now.compactLevel).toBe(3);
      expect(levelEvents(db, "gov-l23").map((e) => e.level)).toEqual([2, 3]);
    } finally {
      db.close();
    }
  });

  test("a small window skips level 1", async () => {
    const { db, rc } = setup("gov-small", { reminderTokens: 2000, effectiveWindow: 3000 });
    try {
      await driveTurn(rc, "do the thing", [3000, 3000]);
      const check = checkGovernor(rc);
      expect(check.level).toBe(2);
      expect(check.compactLevel).toBe(2);
      expect(levelEvents(db, "gov-small").map((e) => e.level)).toEqual([2]);
      expect(rc.pendingNotes).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("tokens follow the usage mark", async () => {
    const { db, rc } = setup("gov-usage");
    try {
      const provider = createStubProvider([stubTurn({ text: "big answer", usage: { inputTokens: 50000, outputTokens: 0 } })]);
      const sent = await sendModelTurn(rc, provider, "loop-1", "do the thing", AbortSignal.timeout(30000));
      sent.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "completed", usageEstimated: false }, { actor: "model" });
      expect(governorTokens(rc)).toBeGreaterThanOrEqual(50000);
    } finally {
      db.close();
    }
  });

  test("resume reads the fired level from the log; compaction resets it", async () => {
    const { db, rc } = setup("gov-resume", { reminderTokens: 3000, effectiveWindow: 10000 });
    try {
      await driveTurn(rc, "do the thing", [7000, 7000]);
      expect(checkGovernor(rc).level).toBe(2);

      const resumed = freshRc(db, rc);
      const again = checkGovernor(resumed);
      expect(again.level).toBe(2);
      expect(again.fired).toBeUndefined();
      expect(again.compactLevel).toBe(2);
      expect(levelEvents(db, "gov-resume")).toHaveLength(1);

      appendEvent(db, "gov-resume", "governor.compacted", { level: 2 }, { actor: "kernel" });
      const rows = projectedTranscript(db, "gov-resume");
      applyRewrite(resumed, {
        kind: "compaction",
        reason: "compact",
        supersedes: rows.map((r) => ({ seq: r.seq, idx: r.idx })),
        entries: [{ source: "harness", item: { kind: "summary", text: "compacted summary" } }],
      });
      const after = freshRc(db, rc);
      expect(firedLevelFromLog(db, "gov-resume")).toBe(0);
      const cleared = checkGovernor(after);
      expect(cleared.level).toBe(0);
      expect(cleared.compactLevel).toBe(0);
    } finally {
      db.close();
    }
  });

  test("reset clears the stretch including a pending note", async () => {
    const { db, rc } = setup("gov-reset");
    try {
      await driveTurn(rc, "do the thing", [7000]);
      expect(checkGovernor(rc).level).toBe(1);
      expect(rc.pendingNotes).toHaveLength(1);
      rc.stepEnded = true;
      resetGovernorStretch(rc);
      expect(rc.governorFired).toBe(0);
      expect(rc.governorPending).toBe(0);
      expect(rc.usageMark).toBeNull();
      expect(rc.stepEnded).toBe(false);
      expect(rc.pendingNotes).toEqual([]);
      const refired = checkGovernor(rc);
      expect(refired.level).toBe(1);
      expect(refired.fired).toBe("remind");
      expect(levelEvents(db, "gov-reset")).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});
