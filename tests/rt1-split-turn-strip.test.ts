import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { rewriteTranscript } from "../src/core/transcript.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { runCompaction } from "../src/graph/engine/compact-run.ts";
import { appendToolResult, noteAppended, sendModelTurn } from "../src/graph/engine/provider-turn.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

const dirs: string[] = [];
const dbs: ReturnType<typeof openLog>[] = [];
afterAll(() => {
  for (const db of dbs) {
    try { db.close(); } catch {}
  }
  for (const d of dirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

type AnthMsg = { role: string; content: { type: string; [k: string]: unknown }[] };
const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\nok`).join("\n");

describe("Repro 6: splitAtTurn second_half uses rc.stripThinkingBefore index against sliced array", () => {
  test("second_half on omit-as-run strips all thinking in sent items when earlier turns are omitted", async () => {
    const profile: DialectProfile = { ...ANTHROPIC, instructionFiles: "off" };
    const base = mkdtempSync(join(tmpdir(), "lma-rt1-a6-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    dbs.push(db);
    startRun(db, "repro-a6");

    const manifest: GraphManifestSpec = {
      id: "repro-split-strip",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };
    const desugared = desugarManifest(manifest, { registry: defaultRegistry(), projectRoot: root });
    const persisted = {
      runId: "repro-a6",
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
    const rc = new RunContext(db, desugared, persisted, { mode: "build", projectRoot: root, stateDir, profile }, {}, new Set(), Date.now());

    const requests: CompiledRequest[] = [];
    let turn = 0;
    const provider = createStubProvider((req) => {
      requests.push(req);
      const msgs = req.body.messages as AnthMsg[];
      const lastText = msgs.at(-1)?.content.map((b) => String(b.text ?? "")).join("") ?? "";
      if (lastText.includes("Stop working on the task")) {
        const sumCalls = requests.filter((r) => {
          const m = r.body.messages as AnthMsg[];
          return (m.at(-1)?.content.map((b) => String(b.text ?? "")).join("") ?? "").includes("Stop working on the task");
        }).length;
        if (sumCalls <= 2) return stubTurn({ text: "bad summary" });
        return stubTurn({ text: SUMMARY });
      }
      const idx = turn++;
      return [
        { type: "reasoning", field: "thinking", delta: `thought ${idx}`, block: 0, signature: `sig${idx}` },
        { type: "text", delta: `step ${idx}`, block: 1 },
        { type: "tool_call", index: 2, id: `c${idx}`, name: "read_file", args: { path: "a" } },
        { type: "finish", reason: "tool_calls" },
      ];
    }, { wire: "anthropic", passBack: "omit-as-run" });

    const s0 = await sendModelTurn(rc, provider, "loop-1", "go", AbortSignal.timeout(10_000));
    s0.record({ nodeId: "loop-1", proposalCount: 1, stopReason: s0.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
    noteAppended(rc, appendToolResult(rc, "c0", true, "res0"));

    const tr0Row = db.query("SELECT seq, idx FROM proj_transcript WHERE run_id = 'repro-a6' ORDER BY seq, idx LIMIT 1 OFFSET 2").get() as { seq: number; idx: number };
    rewriteTranscript(db, "repro-a6", {
      kind: "supersede",
      reason: "supersede tr0",
      supersedes: [tr0Row],
      entries: [{ source: "harness", item: { kind: "tool_result", toolCallId: "c0", ok: true, content: "edited tr0" } }],
    });

    const afterRewrite = new RunContext(db, desugared, persisted, { mode: "build", projectRoot: root, stateDir, profile }, {}, new Set(), Date.now());
    for (let i = 1; i < 4; i++) {
      const s = await sendModelTurn(afterRewrite, provider, "loop-1", undefined, AbortSignal.timeout(10_000));
      s.record({ nodeId: "loop-1", proposalCount: 1, stopReason: s.turn.stopReason, usageEstimated: false, estimatedCostUsd: 0 }, { actor: "model" });
      noteAppended(afterRewrite, appendToolResult(afterRewrite, `c${i}`, true, `res${i}`));
    }

    const fresh = new RunContext(db, desugared, persisted, { mode: "build", projectRoot: root, stateDir, profile }, {}, new Set(), Date.now());
    const comp = await runCompaction(fresh, provider, "loop-1", 2, { reminderTokens: 50 }, AbortSignal.timeout(10_000));
    expect(comp.ok).toBe(true);

    const sumReqs = requests.filter((r) => {
      const m = r.body.messages as AnthMsg[];
      return (m.at(-1)?.content.map((b) => String(b.text ?? "")).join("") ?? "").includes("Stop working on the task");
    });
    expect(sumReqs).toHaveLength(4);
    const secondHalfMsgs = sumReqs[3]!.body.messages as AnthMsg[];
    const a2Msg = secondHalfMsgs[1]!;
    const a3Msg = secondHalfMsgs[3]!;
    expect(a2Msg.content.some((b) => b.type === "thinking")).toBe(false);
    expect(a3Msg.content.some((b) => b.type === "thinking")).toBe(false);
  });
});
