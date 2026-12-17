import { defaultRegistry } from "../src/tools/registry.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { appendTranscript, type TranscriptEntry } from "../src/core/transcript.ts";
import { liveRows } from "../src/context/mask.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphExecutorOptions, PersistedGraphState } from "../src/graph/engine/types.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";

export const FIXTURE_DIR = join(import.meta.dir, "fixtures", "m6f-fold");
export const GOLDEN_PATH = join(FIXTURE_DIR, "golden.json");

export type LogStep = { transcript: TranscriptEntry } | { event: { kind: string; payload: Record<string, unknown> } };

export interface FoldFixture {
  scenario: string;
  reminderTokens: number;
  log: LogStep[];
  summaryReply: string;
}

export interface FoldReplay {
  request: { sha256: string; body: Record<string, unknown> };
  record: Record<string, unknown>;
}

export const ARMS = ["plain", "cards"] as const;
export type Arm = (typeof ARMS)[number];
export type FoldGolden = Record<Arm, FoldReplay>;

export function loadFixture(): FoldFixture {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, "input.json"), "utf8")) as FoldFixture;
}

export function readGoldenText(): string {
  return readFileSync(GOLDEN_PATH, "utf8").replace(/\r\n/g, "\n");
}

const RUN_ID = "m6f-replay";
const STARTED_AT = Date.UTC(2026, 11, 10);

const manifest: GraphManifestSpec = {
  id: "m6f-replay",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

function payloads(events: ReturnType<typeof readRun>, kind: string): Record<string, unknown>[] {
  return events.filter((e) => e.kind === kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

export async function replayFold(arm: Arm, fx: FoldFixture = loadFixture()): Promise<FoldReplay> {
  const base = mkdtempSync(join(tmpdir(), "m6f-replay-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  try {
    startRun(db, RUN_ID);
    const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
    const persisted: PersistedGraphState = {
      runId: RUN_ID,
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      cursor: { currentNodeId: null, frames: [], stateEntries: [], observations: [], trackedPaths: [], consecutiveFailures: 0, callHistory: [], repairCounts: [], pendingProposal: null },
    };
    const registry = arm === "cards" ? { registry: codeGraphRegistry(effectiveCodeGraph({ historyTools: true }, undefined)) } : {};
    const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, ...registry };
    const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), STARTED_AT);
    const proposals = new Map<unknown, number>();
    for (const step of fx.log) {
      if ("transcript" in step) {
        appendTranscript(db, RUN_ID, [step.transcript]);
        continue;
      }
      const { kind, payload } = step.event;
      const proposalId = kind === "tool.result" ? proposals.get(payload["toolCallId"]) : undefined;
      const ev = appendEvent(db, RUN_ID, kind, proposalId === undefined ? payload : { ...payload, proposalId }, { actor: "kernel" });
      if (kind === "tool.proposed") proposals.set(payload["toolCallId"], ev.id);
    }
    const provider = createStubProvider(() => stubTurn({ text: fx.summaryReply, usage: { inputTokens: 900, outputTokens: 120 } }));
    const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: fx.reminderTokens }, AbortSignal.timeout(10_000));
    if (!out.ok) throw new Error(`compaction failed: ${JSON.stringify(out.attempts)}`);
    if (provider.requests.length !== 1) throw new Error(`expected one summary request, got ${provider.requests.length}`);
    const req = provider.requests[0]!;
    const events = readRun(db, RUN_ID);
    const record = {
      steps: out.result.steps,
      headers: req.headers ?? {},
      modelRequest: payloads(events, "model.request"),
      rewrite: payloads(events, "transcript.rewrite"),
      compacted: payloads(events, "governor.compacted"),
      live: liveRows(db, RUN_ID).map((r) => ({ source: r.source, item: r.item })),
    };
    const scrub = (s: string) => s.split(root).join("<root>").split(stateDir).join("<state>");
    const bytes = scrub(canonicalJson(req.body));
    return {
      request: { sha256: sha256Hex(bytes), body: JSON.parse(bytes) as Record<string, unknown> },
      record: JSON.parse(scrub(JSON.stringify(record))) as Record<string, unknown>,
    };
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
}

export async function replayAll(): Promise<FoldGolden> {
  return { plain: await replayFold("plain"), cards: await replayFold("cards") };
}

export function serializeGolden(g: FoldGolden): string {
  return `${JSON.stringify(g, null, 2)}\n`;
}
