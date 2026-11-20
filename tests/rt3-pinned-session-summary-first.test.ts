import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { summarySender } from "../src/graph/engine/compact-run.ts";
import { pinnedSession } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");

describe("rt3: summary-first run splits the pinned session", () => {
  test("a summary logged before any model turn pins the resumed session instead of minting a new one", async () => {
    const base = mkdtempSync(join(tmpdir(), "r3d-sessfirst-"));
    try {
      const root = join(base, "proj");
      const stateDir = join(base, "state");
      mkdirSync(root, { recursive: true });
      mkdirSync(stateDir, { recursive: true });

      const manifest: GraphManifestSpec = {
        id: "sess-first",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "loop-1",
        nodes: [
          { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
          { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "loop-1", to: "stop-1" }],
      };
      const runId = "r-sess-first";
      const db = openLog(":memory:");
      try {
        startRun(db, runId);
        const desugared = desugarManifest(manifest, { projectRoot: root });
        const persisted = {
          v: 2 as const,
          runId,
          manifest,
          registrySnapshot: desugared.registrySnapshot,
          planEnvelope: desugared.planEnvelope,
          cursor: {
            currentNodeId: "loop-1",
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
        const opts = { mode: "build" as const, projectRoot: root, stateDir, profile: OPENCODE_GO };

        const rc1 = new RunContext(db, desugared, persisted, opts, {}, new Set(), 0);
        const stub = createStubProvider([stubTurn({ text: SUMMARY })]);
        const send = summarySender(rc1, stub, "loop-1", new AbortController().signal);
        const res = await send([], "whole");
        expect(res.error).toBeUndefined();

        const logged = readRun(db, runId).find((e) => e.kind === "model.request");
        const s1 = (JSON.parse(logged!.payload) as { sessionId?: unknown }).sessionId as string;
        expect(typeof s1).toBe("string");

        const rc2 = new RunContext(db, desugared, persisted, opts, {}, new Set(), 0);
        const s2 = pinnedSession(rc2);
        expect(s2).toBe(s1);
      } finally {
        db.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
