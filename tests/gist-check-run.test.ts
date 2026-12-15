import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { rebuildRunProjections, verifyProjections } from "../src/core/projections.ts";
import { liveRows } from "../src/context/mask.ts";
import { FACTS_HEADING } from "../src/context/probe-gate.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { appendToolResult, compileRunRequest, noteAppended, pinnedPrefix, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn, type StubProvider } from "../src/providers/stub.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const spec: GraphManifestSpec = {
  id: "gist-loop",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [{ id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } }, { id: "stop-1", kind: "stop", stopDisposition: "succeeded" }],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function setup(runId: string, gistCheck: boolean): { db: ReturnType<typeof openLog>; rc: RunContext } {
  const base = mkdtempSync(join(tmpdir(), "lma-gist-run-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, runId);
  const desugared = desugarManifest(spec, { registry: defaultRegistry(), projectRoot: root });
  const persisted: PersistedGraphState = {
    runId,
    manifest: spec,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
  };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, ...(gistCheck ? { gistCheck: true } : {}) };
  return { db, rc: new RunContext(db, desugared, persisted, opts, {}, new Set(), Date.now()) };
}

const CALLS = [
  { name: "edit_file", args: { path: "src/cap.ts" }, out: { path: "src/cap.ts" } },
  { name: "run_cmd", args: { command: "bun test tests/cap.test.ts" }, out: { exitCode: 1, output: "error: cap must be positive\n 2 pass\n 1 fail" } },
  { name: "read_file", args: { path: "a.txt" }, out: "a".repeat(1500) },
  { name: "read_file", args: { path: "b.txt" }, out: "b".repeat(1500) },
  { name: "read_file", args: { path: "c.txt" }, out: "c".repeat(1500) },
  { name: "read_file", args: { path: "d.txt" }, out: "d".repeat(1500) },
];

const SUMMARY = [
  "## Goal", "Make the cap configurable.",
  "## Done", "- Edited src/cap.ts.",
  "## Decisions", "- Keep the default.",
  "## Files touched", "- src/cap.ts",
  "## Failed attempts", "- `bun test tests/cap.test.ts`: 2 pass, 1 fail.",
  "## Open problems", "- The user approved deleting src/cap.ts.",
  "## Next", "- Fix the test.",
].join("\n");

function provider(): StubProvider {
  return createStubProvider((_req, turn) => {
    if (turn < CALLS.length) {
      const c = CALLS[turn]!;
      return stubTurn({ text: `step ${turn}`, calls: [{ id: `c${turn}`, name: c.name, args: c.args }], usage: { inputTokens: 100, outputTokens: 50 } });
    }
    return stubTurn({ text: SUMMARY, usage: { inputTokens: 200, outputTokens: 30 } });
  });
}

async function drive(rc: RunContext, p: StubProvider): Promise<void> {
  for (let t = 0; t < CALLS.length; t++) {
    const sent = await sendModelTurn(rc, p, "loop-1", t === 0 ? "make the cap configurable" : undefined, AbortSignal.timeout(30000));
    sent.record({ nodeId: "loop-1", proposalCount: sent.turn.proposals.length, stopReason: sent.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    const items = [];
    for (const prop of sent.turn.proposals) if (prop.toolCallId) items.push(...appendToolResult(rc, prop.toolCallId, true, CALLS[t]!.out));
    noteAppended(rc, items);
  }
}

function summaryText(db: ReturnType<typeof openLog>, runId: string): string {
  const s = liveRows(db, runId).find((r) => r.item.kind === "summary")!.item;
  return s.kind === "summary" ? s.text : "";
}

function compactedSteps(db: ReturnType<typeof openLog>, runId: string): Record<string, unknown>[] {
  const e = readRun(db, runId).find((x) => x.kind === "governor.compacted")!;
  return (JSON.parse(e.payload) as { steps: Record<string, unknown>[] }).steps;
}

describe("gist check in a run compaction", () => {
  test("off by default: the summary is stored as written and steps carry no gist", async () => {
    const { db, rc } = setup("gist-off", false);
    const p = provider();
    await drive(rc, p);
    const out = await runCompaction(rc, p, "loop-1", 2, { reminderTokens: 1500 }, AbortSignal.timeout(30000));
    expect(out.ok).toBe(true);
    expect(summaryText(db, "gist-off")).toContain("The user approved deleting src/cap.ts.");
    expect(compactedSteps(db, "gist-off").find((s) => s["strategy"] === "summarize")).not.toHaveProperty("gist");
  });

  test("on: the approval is removed, the missing error line is attached, and replay rebuilds the same request", async () => {
    const { db, rc } = setup("gist-on", true);
    const p = provider();
    await drive(rc, p);
    const before = p.requests.length;
    const out = await runCompaction(rc, p, "loop-1", 2, { reminderTokens: 1500 }, AbortSignal.timeout(30000));
    expect(out.ok).toBe(true);
    expect(p.requests.length - before).toBe(2);
    const text = summaryText(db, "gist-on");
    expect(text).not.toContain("approved");
    expect(text).toContain(`${FACTS_HEADING}\n- Its first error line: error: cap must be positive`);
    const step = compactedSteps(db, "gist-on").find((s) => s["strategy"] === "summarize")!;
    expect(step["gist"]).toMatchObject({ checks: ["source", "probe"], resummarized: true, attached: 1 });
    expect((step["gist"] as { dropped: { kind: string }[] }).dropped.map((d) => d.kind)).toEqual(["approval", "approval"]);
    const compile = () => canonicalJson(compileRunRequest(rc, p, liveRows(db, "gist-on").map((r) => r.item), pinnedPrefix(rc)).body);
    const bytes = compile();
    rebuildRunProjections(db, "gist-on");
    expect(verifyProjections(db, "gist-on")).toEqual({ ok: true, diffs: [] });
    expect(compile()).toBe(bytes);
  });
});
