import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph, type CodeGraphConfig } from "../src/config/code-graph-config.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { canonicalJson } from "../src/core/jcs.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { liveRows } from "../src/context/mask.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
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

const RUN_ID = "m6e-trims-compaction";
const STARTED_AT = Date.UTC(2026, 11, 10);

const manifest: GraphManifestSpec = {
  id: "m6e-trims-compaction",
  version: "1.0.0",
  tier: "direct",
  entryNodeId: "loop-1",
  nodes: [
    { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
    { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
  ],
  edges: [{ from: "loop-1", to: "stop-1" }],
};

const READ_CONTENT = `line one\nline two\nline three\n${"A".repeat(3000)}`;
const FAIL_OUTPUT = `bun test v1.4.4\nsrc/a.test.ts:\nerror: expect(received).toBe(expected) got 41\n  3 pass\n  1 fail\n${"x".repeat(3000)}`;
const PASS_OUTPUT = "bun test v1.4.4\n\n 5 pass\n 0 fail";
const SUMMARY = "## Goal\nFix the failing test in this repo.\n\n## Done\n- Read a.txt, edited it, ran bun test to green.\n\n## Decisions\n- Fix the source, not the test.\n\n## Files touched\n- a.txt\n\n## Failed attempts\n- bun test failed once with an expect mismatch; fixed at the next run.\n\n## Open problems\n- none\n\n## Next\n- Wait for the next request.";

type Db = ReturnType<typeof openLog>;

function toolGroup(
  db: Db,
  runId: string,
  id: string,
  tool: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
  content: string,
  ok = true,
): void {
  appendTranscript(db, runId, [
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: tool, args }] } },
  ]);
  const prop = appendEvent(db, runId, "tool.proposed", { tool, args }, { actor: "model" });
  appendEvent(db, runId, "tool.result", { tool, proposalId: prop.id, ...result }, { actor: "tool" });
  appendTranscript(db, runId, [{ source: "tool", item: { kind: "tool_result", toolCallId: id, ok, content } }]);
}

function seedScenario(db: Db, runId: string): void {
  appendTranscript(db, runId, [{ source: "user", item: { kind: "user_text", text: "Fix the failing test in this repo." } }]);
  toolGroup(db, runId, "c-read", "read_file", { path: "a.txt" }, { ok: true, output: { path: "a.txt", content: READ_CONTENT } }, READ_CONTENT);
  toolGroup(
    db,
    runId,
    "c-edit",
    "edit_file",
    { path: "a.txt", oldText: "x", newText: "y" },
    { ok: true, output: { path: "a.txt" } },
    JSON.stringify({ path: "a.txt" }),
  );
  toolGroup(db, runId, "c-fail", "run_cmd", { command: "bun test" }, { ok: true, output: { exitCode: 1, output: FAIL_OUTPUT } }, FAIL_OUTPUT);
  toolGroup(db, runId, "c-pass", "run_cmd", { command: "bun test" }, { ok: true, output: { exitCode: 0, output: PASS_OUTPUT } }, PASS_OUTPUT);
  toolGroup(db, runId, "c-tail", "read_file", { path: "b.txt" }, { ok: true, output: { path: "b.txt", content: "hi" } }, "hi");
}

interface ScenarioOut {
  steps: { strategy: string; tokensBefore: number; tokensAfter: number }[];
  rewriteKinds: string[];
  rewriteRaw: string[];
  liveJson: string;
  requests: unknown[];
}

async function runOnce(graph: CodeGraphConfig | undefined, passBack?: "omit-as-run"): Promise<ScenarioOut> {
  const base = mkdtempSync(join(tmpdir(), "m6e-trims-"));
  dirs.push(base);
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
    const opts: GraphExecutorOptions = { mode: "build", projectRoot: root, stateDir, codeGraph: effectiveCodeGraph(graph, undefined) };
    const rc = new RunContext(db, desugared, persisted, opts, {}, new Set(), STARTED_AT);
    seedScenario(db, RUN_ID);
    const script = () => stubTurn({ text: SUMMARY, usage: { inputTokens: 900, outputTokens: 120 } });
    const provider = passBack === undefined ? createStubProvider(script) : createStubProvider(script, { passBack });
    const out = await runCompaction(rc, provider, "loop-1", 2, { reminderTokens: 400 }, AbortSignal.timeout(10_000));
    if (!out.ok) throw new Error(`compaction failed: ${JSON.stringify(out.attempts)}`);
    const events = readRun(db, RUN_ID);
    const payloads = (kind: string): Record<string, unknown>[] =>
      events.filter((e) => e.kind === kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
    const compacted = payloads("governor.compacted");
    const rewrites = payloads("transcript.rewrite");
    const scrub = (s: string): string => s.split(root).join("<root>").split(stateDir).join("<state>");
    return {
      steps: compacted.flatMap((c) => (c["steps"] as ScenarioOut["steps"])),
      rewriteKinds: rewrites.map((r) => r["kind"] as string),
      rewriteRaw: events.filter((e) => e.kind === "transcript.rewrite").map((e) => e.payload),
      liveJson: canonicalJson(liveRows(db, RUN_ID).map((r) => ({ source: r.source, item: r.item }))),
      requests: provider.requests.map((r) => JSON.parse(scrub(canonicalJson(r.body))) as unknown),
    };
  } finally {
    db.close();
  }
}

describe("m6e trims through runCompaction", () => {
  test("flags on: stale reads and clean failures trim before the summary", async () => {
    const out = await runOnce({ staleReads: true, cleanFailures: true });
    for (const strategy of ["stale_reads", "clean_failures"]) {
      const step = out.steps.find((s) => s.strategy === strategy);
      expect(step).toBeDefined();
      expect(step!.tokensAfter).toBeLessThan(step!.tokensBefore);
    }
    expect(out.rewriteKinds.filter((k) => k === "stale_read")).toHaveLength(1);
    expect(out.rewriteKinds.filter((k) => k === "failed_attempt")).toHaveLength(1);
  });

  test("the same scenario compacts byte-identically twice", async () => {
    const first = await runOnce({ staleReads: true, cleanFailures: true });
    const second = await runOnce({ staleReads: true, cleanFailures: true });
    expect(second.rewriteRaw).toEqual(first.rewriteRaw);
    expect(second.liveJson).toBe(first.liveJson);
    expect(second.requests).toEqual(first.requests);
  });

  test("no flags: the trims do not run", async () => {
    const out = await runOnce({});
    expect(out.steps.map((s) => s.strategy)).not.toContain("stale_reads");
    expect(out.steps.map((s) => s.strategy)).not.toContain("clean_failures");
    expect(out.rewriteKinds).not.toContain("stale_read");
    expect(out.rewriteKinds).not.toContain("failed_attempt");
  });

  test("omit-as-run: the trims do not run even with the flags on", async () => {
    const out = await runOnce({ staleReads: true, cleanFailures: true }, "omit-as-run");
    expect(out.steps.map((s) => s.strategy)).not.toContain("stale_reads");
    expect(out.steps.map((s) => s.strategy)).not.toContain("clean_failures");
    expect(out.rewriteKinds).not.toContain("stale_read");
    expect(out.rewriteKinds).not.toContain("failed_attempt");
  });
});
