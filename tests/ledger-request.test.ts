import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEDGER_HEADING } from "../src/context/ledger/ledger.ts";
import { addLedgerEntry, retireLedgerEntry } from "../src/context/ledger/store.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { governBeforeTurn } from "../src/graph/engine/govern-turn.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nnotes`).join("\n");
const isSummaryRequest = (r: CompiledRequest) => JSON.stringify(r.body.messages).includes("Stop working on the task");
const ledgerCopies = (r: CompiledRequest) =>
  (r.body.messages as { content?: unknown }[]).filter((m) => typeof m.content === "string" && m.content.includes(LEDGER_HEADING));

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const manifest: GraphManifestSpec = {
  id: "ledger-request",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", prompt: "start task", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

export function ledgerRun(runId: string, extra: Partial<GraphExecutorOptions> = {}) {
  const base = mkdtempSync(join(tmpdir(), "ledger-request-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  startRun(db, runId);
  const desugared = desugarManifest(manifest, { projectRoot: root });
  const persisted: PersistedGraphState = {
    v: 2,
    runId,
    manifest,
    registrySnapshot: desugared.registrySnapshot,
    planEnvelope: desugared.planEnvelope,
    cursor: { currentNodeId: "loop-1", frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
  };
  const profile = { ...OPENCODE_GO, passBack: "none" as const, instructionFiles: "off" as const, governor: { effectiveWindow: 100_000 } };
  const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, profile, ...extra };
  const rc = (more: Partial<GraphExecutorOptions> = {}) => new RunContext(db, desugared, persisted, { ...opts, ...more }, {}, new Set(), Date.now());
  return { db, rc, root };
}

async function turn(rc: RunContext, prompt: string | undefined, inputTokens = 100): Promise<CompiledRequest> {
  const p = createStubProvider([stubTurn({ text: "ok", usage: { inputTokens, outputTokens: 10 } })], { passBack: "none" });
  const sent = await sendModelTurn(rc, p, "loop-1", prompt, AbortSignal.timeout(10_000));
  sent.record({ nodeId: "loop-1", proposalCount: 0, stopReason: "continue", usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
  return p.requests[0]!;
}

describe("ledger in the request", () => {
  test("an empty ledger adds nothing", async () => {
    const { rc } = ledgerRun("empty");
    const req = await turn(rc(), "start task");
    expect(ledgerCopies(req)).toHaveLength(0);
  });

  test("delivered once, re-sent only on change, and after a forced compaction", async () => {
    const { db, rc } = ledgerRun("r");
    await turn(rc(), "start task");
    addLedgerEntry(db, "r", { runId: "r" }, { kind: "decision", text: "tokens must be 15 minutes, single use", source: "user_message", seq: 1 });
    const second = await turn(rc(), undefined);
    expect(ledgerCopies(second)).toHaveLength(1);
    expect(JSON.stringify(ledgerCopies(second)[0])).toContain("tokens must be 15 minutes, single use");
    const third = await turn(rc(), undefined, 100_000);
    expect(ledgerCopies(third)).toHaveLength(1);

    const forced = rc({ forceCompaction: true });
    noteAppended(forced, appendToolResult(forced, "none", true, "x".repeat(6_000)));
    const summarizer = createStubProvider((req) => stubTurn({ text: isSummaryRequest(req) ? SUMMARY : "done" }), { passBack: "none" });
    await governBeforeTurn(forced, summarizer, "loop-1", "loop-1", []);
    expect(readRun(db, "r").some((e) => e.kind === "governor.compacted")).toBe(true);
    const after = await turn(rc(), undefined);
    const msgs = (after.body.messages as { content?: unknown }[]).map((m) => JSON.stringify(m.content ?? ""));
    const summaryAt = msgs.findIndex((m) => m.includes(`## ${SUMMARY_SECTIONS[0]}`));
    expect(summaryAt).toBeGreaterThan(0);
    expect(msgs.findLastIndex((m) => m.includes(LEDGER_HEADING))).toBeGreaterThan(summaryAt);
    expect(ledgerCopies(after).length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(ledgerCopies(after).at(-1))).toContain("tokens must be 15 minutes, single use");

    retireLedgerEntry(db, "r", { runId: "r" }, "c1", "user");
    const retired = await turn(rc(), undefined);
    const last = JSON.stringify(ledgerCopies(retired).at(-1));
    expect(last).toContain("none");
    expect(last).not.toContain("15 minutes");
    expect(ledgerCopies(await turn(rc(), undefined))).toHaveLength(ledgerCopies(retired).length);
  });
});
