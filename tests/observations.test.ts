import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { readManifest } from "../src/core/state-dir.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runGraph } from "../src/graph/executor.ts";
import { boundObservation, boundObservations, OBSERVATIONS_PROVISIONAL, pushObservation } from "../src/graph/engine/observations.ts";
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

function scratch(): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-obs-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function loopManifest(): GraphManifestSpec {
  return {
    id: "obs-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

describe("observations", () => {
  test("a short output passes through unchanged", () => {
    const o = { tool: "read_file", ok: true, output: "hi" };
    expect(boundObservation(o)).toBe(o);
  });

  test("a short object output passes through unchanged", () => {
    const o = { tool: "read_file", ok: true, output: { path: "a.txt" } };
    expect(boundObservation(o)).toBe(o);
  });

  test("a 5,000-char output is cut to 2,000 chars plus the marker", () => {
    const o = { tool: "read_file", ok: true, output: "x".repeat(5_000) };
    const b = boundObservation(o) as { output: string };
    expect(b).not.toBe(o);
    expect(b.output.slice(0, 2_000)).toBe("x".repeat(2_000));
    expect(b.output.endsWith("\n[… 3000 more characters]")).toBe(true);
  });

  test("an object output whose JSON is long is stringified and cut", () => {
    const output = { content: "y".repeat(5_000) };
    const json = JSON.stringify(output);
    const b = boundObservation({ tool: "t", ok: true, output }) as { output: string };
    expect(typeof b.output).toBe("string");
    expect(b.output.slice(0, 2_000)).toBe(json.slice(0, 2_000));
    expect(b.output.endsWith(`\n[… ${json.length - 2_000} more characters]`)).toBe(true);
  });

  test("a long error is cut", () => {
    const b = boundObservation({ kind: "model_error", error: "e".repeat(3_000) }) as { error: string };
    expect(b.error.slice(0, 2_000)).toBe("e".repeat(2_000));
    expect(b.error.endsWith("\n[… 1000 more characters]")).toBe(true);
  });

  test("60 pushes leave the last 50 in order", () => {
    const list: unknown[] = [];
    for (let i = 0; i < 60; i++) pushObservation(list, { i, output: "s" });
    expect(list).toHaveLength(OBSERVATIONS_PROVISIONAL.maxEntries);
    expect((list[0] as { i: number }).i).toBe(10);
    expect((list[49] as { i: number }).i).toBe(59);
  });

  test("boundObservations keeps the last entries", () => {
    const list = Array.from({ length: 70 }, (_, i) => ({ i }));
    const out = boundObservations(list) as { i: number }[];
    expect(out).toHaveLength(50);
    expect(out[0]!.i).toBe(20);
    expect(out[49]!.i).toBe(69);
  });

  test("a RunContext built from a persisted state with 70 observations holds 50", () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    try {
      const spec = loopManifest();
      const desugared = desugarManifest(spec, { registry: defaultRegistry(), projectRoot: root });
      const persisted: PersistedGraphState = {
        runId: "obs-rc",
        manifest: spec,
        registrySnapshot: desugared.registrySnapshot,
        planEnvelope: desugared.planEnvelope,
        cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: Array.from({ length: 70 }, (_, i) => ({ i })), trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
      };
      const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir };
      const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now());
      expect(rc.observations).toHaveLength(50);
      expect((rc.observations[0] as { i: number }).i).toBe(20);
    } finally {
      db.close();
    }
  });

  test("a paused run writes a cut observation while the transcript keeps the full result", async () => {
    const { root, stateDir } = scratch();
    writeFileSync(join(root, "big.txt"), "x".repeat(5_000));
    const db = openLog(":memory:");
    try {
      const provider = createStubProvider((_req, _turn) =>
        stubTurn({ text: "working", calls: [{ name: "read_file", args: { path: "big.txt" } }], control: { stopReason: "continue" } }),
      );
      const out = await runGraph(db, "obs-budget", loopManifest(), {
        mode: "build",
        projectRoot: root,
        stateDir,
        maxSteps: 5,
        provider,
        repeatedCallWarn: 99,
        repeatedCallPause: 99,
      });
      expect(out.status).toBe("paused");
      expect(out.pauseReason).toBe("budget_threshold");
      const planRef = (() => {
        const events = readRun(db, "obs-budget");
        for (let i = events.length - 1; i >= 0; i--) {
          if (events[i]!.kind === "plan.state") return (JSON.parse(events[i]!.payload) as { planRef: string }).planRef;
        }
        throw new Error("no plan.state event");
      })();
      const persisted = readManifest<PersistedGraphState>(stateDir, planRef);
      expect(persisted.cursor.observations.length).toBeGreaterThan(0);
      const last = persisted.cursor.observations[persisted.cursor.observations.length - 1] as { output: unknown };
      expect(typeof last.output).toBe("string");
      const items = projectedTranscript(db, "obs-budget").map((r) => loadTranscriptItem(db, r.blob_ref));
      const full = items.find((i) => i.kind === "tool_result" && (i as { content: string }).content.includes("x".repeat(5_000)));
      expect(full).toBeDefined();
      const content = (full as { kind: "tool_result"; content: string }).content;
      const cut = last.output as string;
      expect(cut.slice(0, 2_000)).toBe(content.slice(0, 2_000));
      expect(cut.endsWith(`\n[… ${content.length - 2_000} more characters]`)).toBe(true);
      expect(content.length).toBeGreaterThan(5_000);
    } finally {
      db.close();
    }
  });
});
