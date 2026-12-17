import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDbBlob } from "../src/core/db-blobs.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { projectedTranscript, rebuildRunProjections } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { checkAppendOnly } from "../src/context/append-only.ts";
import { compile } from "../src/context/compiler.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { appendToolResult, applyRewrite, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn, type StubProvider, type StubTurn } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
    }
  }
});

function loop(): GraphManifestSpec {
  return {
    id: "rewrite-loop",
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
  const base = mkdtempSync(join(tmpdir(), "lma-eng-rewrite-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, runId);
  const spec = loop();
  const desugared = desugarManifest(spec, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    runId,
    manifest: spec,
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

async function driveTurn(rc: RunContext, provider: StubProvider, prompt: string | undefined): Promise<void> {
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
  const items = [];
  for (const p of sent.turn.proposals) {
    if (p.toolCallId) items.push(...appendToolResult(rc, p.toolCallId, true, `contents for ${p.tool}`));
  }
  noteAppended(rc, items);
}

function turns(): StubTurn[] {
  const call = (id: string, path: string) => stubTurn({ text: `working ${id}`, calls: [{ id, name: "read_file", args: { path } }] });
  return [call("t0", "a.txt"), call("t1", "b.txt"), call("t2", "a.txt"), stubTurn({ text: "done" })];
}

type Msg = { role: string; content?: unknown; tool_calls?: { id: string }[]; tool_call_id?: string };

describe("engine rewrite", () => {
  test("consecutive requests grow append-only", async () => {
    const { db, rc } = setup("rewrite-base");
    try {
      const provider = createStubProvider(turns());
      await driveTurn(rc, provider, "do the thing");
      await driveTurn(rc, provider, undefined);
      await driveTurn(rc, provider, undefined);
      await driveTurn(rc, provider, undefined);
      expect(provider.requests).toHaveLength(4);
      for (let i = 1; i < 4; i++) {
        expect(
          checkAppendOnly(
            provider.requests[i - 1]!.body as Record<string, unknown>,
            provider.requests[i]!.body as Record<string, unknown>,
          ),
        ).toEqual({ ok: true });
      }
    } finally {
      db.close();
    }
  });

  test("a compaction rewrite between turns breaks and restores the prefix", async () => {
    const { db, rc } = setup("rewrite-mid");
    try {
      const scripted = turns();
      const provider = createStubProvider((req, turn) => {
        if (turn === 1) {
          const rows = projectedTranscript(db, "rewrite-mid");
          const first = rows[0]!;
          applyRewrite(rc, {
            kind: "compaction",
            reason: "compact old context",
            supersedes: rows
              .filter((r) => !(r.seq === first.seq && r.idx === first.idx))
              .map((r) => ({ seq: r.seq, idx: r.idx })),
            entries: [{ source: "harness", item: { kind: "summary", text: "earlier work summarized" } }],
          });
        }
        return scripted[turn]!;
      });
      await driveTurn(rc, provider, "do the thing");
      await driveTurn(rc, provider, undefined);
      await driveTurn(rc, provider, undefined);
      await driveTurn(rc, provider, undefined);
      expect(provider.requests).toHaveLength(4);
      const bodies = provider.requests.map((r) => r.body as Record<string, unknown>);
      expect(checkAppendOnly(bodies[0]!, bodies[1]!)).toEqual({ ok: true });
      expect(checkAppendOnly(bodies[1]!, bodies[2]!)).toEqual({ ok: false, reason: "message", index: 2 });
      const msgs = bodies[2]!.messages as Msg[];
      expect(msgs.map((m) => m.role)).toEqual(["system", "user", "user", "assistant", "tool"]);
      expect(msgs[1]!.content).toBe("do the thing");
      expect(msgs[2]!.content).toBe("earlier work summarized");
      expect(msgs[3]!.content).toBe("working t1");
      expect(msgs[3]!.tool_calls).toHaveLength(1);
      expect(msgs[4]!.tool_call_id).toBe(msgs[3]!.tool_calls![0]!.id);
      expect(checkAppendOnly(bodies[2]!, bodies[3]!)).toEqual({ ok: true });
      const events = readRun(db, "rewrite-mid");
      const reqIdx = events.map((e, i) => (e.kind === "model.request" ? i : -1)).filter((i) => i >= 0);
      expect(reqIdx).toHaveLength(4);
      const between = events.slice(reqIdx[0]! + 1, reqIdx[1]!).filter((e) => e.kind === "transcript.rewrite");
      expect(between).toHaveLength(1);
      rebuildRunProjections(db, "rewrite-mid");
      const request3 = events[reqIdx[2]!]!;
      const live = projectedTranscript(db, "rewrite-mid").filter((r) => r.seq < request3.seq && r.superseded_by === null);
      const items = live.map((r) => loadTranscriptItem(db, r.blob_ref));
      const firstPayload = JSON.parse(events[reqIdx[0]!]!.payload) as { prefixRef: string };
      const prefixBytes = readDbBlob(db, firstPayload.prefixRef).toString("utf8");
      expect(canonicalJson(compile(prefixBytes, items, { passBack: "none" }).body)).toBe(canonicalJson(bodies[2]));
    } finally {
      db.close();
    }
  });
});
