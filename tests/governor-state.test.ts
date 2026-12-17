import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { applyRewrite, pinnedSession, runTranscript, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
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

function spec(): GraphManifestSpec {
  return {
    id: "governor-state-loop",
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

function setup(runId: string): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-gov-state-"));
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
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

async function driveTurn(rc: RunContext, provider: ReturnType<typeof createStubProvider>, prompt: string | undefined): Promise<void> {
  const sent = await sendModelTurn(rc, provider, "loop-1", prompt, AbortSignal.timeout(30000));
  sent.record(
    {
      nodeId: "loop-1",
      proposalCount: sent.turn.proposals.length,
      stopReason: sent.turn.stopReason,
      usageEstimated: false,
      estimatedCostUsd: sent.turn.estimatedCostUsd ?? 0,
    },
    { actor: "model" },
  );
}

describe("governor per-run state", () => {
  test("a turn with usage sets the mark; a rewrite clears it", async () => {
    const { db, rc } = setup("gov-usage");
    try {
      const provider = createStubProvider([stubTurn({ text: "hi", usage: { inputTokens: 111, outputTokens: 22 } })]);
      await driveTurn(rc, provider, "do the thing");
      expect(rc.usageMark).toEqual({ usage: { inputTokens: 111, outputTokens: 22 }, atLength: runTranscript(rc).length });
      const rows = projectedTranscript(db, "gov-usage");
      const first = rows[0]!;
      applyRewrite(rc, {
        kind: "compaction",
        reason: "compact",
        supersedes: rows.filter((r) => !(r.seq === first.seq && r.idx === first.idx)).map((r) => ({ seq: r.seq, idx: r.idx })),
        entries: [{ source: "harness", item: { kind: "summary", text: "earlier work" } }],
      });
      expect(rc.usageMark).toBeNull();
    } finally {
      db.close();
    }
  });

  test("a pending note goes out last, is logged harness-sourced, and clears; a throw keeps it", async () => {
    const { db, rc } = setup("gov-note");
    try {
      const first = createStubProvider([stubTurn({ text: "start" })]);
      await driveTurn(rc, first, "do the thing");
      rc.pendingNotes.push({ source: "harness", item: { kind: "note", text: "reminder-note-body" } });
      const second = createStubProvider([stubTurn({ text: "after note" })]);
      const sent = await sendModelTurn(rc, second, "loop-1", undefined, AbortSignal.timeout(30000));
      const body = second.requests[0]!.body as { messages: { content?: unknown }[] };
      const last = body.messages[body.messages.length - 1]!;
      expect(String(last.content)).toContain("reminder-note-body");
      const seqBefore = readRun(db, "gov-note").length;
      sent.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "completed", usageEstimated: false }, { actor: "model" });
      expect(rc.pendingNotes).toEqual([]);
      const fresh = readRun(db, "gov-note").slice(seqBefore);
      const noteLogged = fresh.some((e) => {
        if (e.kind !== "transcript.append") return false;
        try {
          const items = (JSON.parse(e.payload) as { items: { source: string; itemKind: string }[] }).items;
          return items.some((i) => i.source === "harness" && i.itemKind === "note");
        } catch {
          return false;
        }
      });
      expect(noteLogged).toBe(true);

      rc.pendingNotes.push({ source: "harness", item: { kind: "note", text: "kept-note" } });
      const failing = createStubProvider(() => {
        throw new Error("upstream down");
      });
      await expect(sendModelTurn(rc, failing, "loop-1", undefined, AbortSignal.timeout(30000))).rejects.toThrow("upstream down");
      expect(rc.pendingNotes).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("pinnedSession prefers the newest session carrier and skips summary requests", () => {
    const { db, rc } = setup("gov-session");
    try {
      appendEvent(db, "gov-session", "model.request", { nodeId: "n", sessionId: "req-old" }, { actor: "kernel" });
      appendEvent(db, "gov-session", "governor.compacted", { sessionId: "compact-new" }, { actor: "kernel" });
      const fresh = new RunContext(db, rc.desugared, rc.persisted, rc.opts, {}, new Set(), Date.now());
      expect(pinnedSession(fresh)).toBe("compact-new");

      const { db: db2, rc: rc2 } = setup("gov-session-2");
      try {
        appendEvent(db2, "gov-session-2", "governor.compacted", { sessionId: "compact-id" }, { actor: "kernel" });
        appendEvent(db2, "gov-session-2", "model.request", { nodeId: "n", sessionId: "summary-id", purpose: "summary" }, { actor: "kernel" });
        const fresh2 = new RunContext(db2, rc2.desugared, rc2.persisted, rc2.opts, {}, new Set(), Date.now());
        expect(pinnedSession(fresh2)).toBe("compact-id");
      } finally {
        db2.close();
      }
    } finally {
      db.close();
    }
  });
});
