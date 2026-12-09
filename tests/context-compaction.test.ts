import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { appendRecallPointer, RECALL_POINTER, stripRecallPointer } from "../src/context/recall/pointer.ts";
import { appendHistoryCards, stripHistoryCards } from "../src/context/fold/chain.ts";
import { SUMMARY_SECTIONS } from "../src/context/summary.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const SUMMARY = SUMMARY_SECTIONS.map((s) => `## ${s}\n${s} notes`).join("\n");
type Msg = { role: string; content?: unknown };
const msgs = (r: CompiledRequest) => r.body.messages as Msg[];
const P = (e: { payload: unknown }): Record<string, unknown> => (typeof e.payload === "string" ? JSON.parse(e.payload) : e.payload) as Record<string, unknown>;
const isSummaryRequest = (r: CompiledRequest) => String(msgs(r).at(-1)?.content ?? "").includes("Stop working on the task");

describe("recall pointer", () => {
  test("is appended after the cards and stripped before re-summarizing", () => {
    const withAll = appendRecallPointer(appendHistoryCards("summary", "[fold f1 seq 0-3 checkpoints -..-]"));
    expect(withAll).toContain(RECALL_POINTER);
    expect(withAll.indexOf("<recall-pointer>")).toBeGreaterThan(withAll.indexOf("</fold-cards>"));
    expect(stripHistoryCards(stripRecallPointer(withAll))).toBe("summary");
    expect(stripRecallPointer(appendRecallPointer("summary"))).toBe("summary");
  });
});

describe("context tools in a run", () => {
  test("a fold request lands only at the compaction point and the summary carries the pointer", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-ctx-compact-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    for (let i = 0; i < 40; i++) writeFileSync(join(root, `big${i}.txt`), `${i}`.padEnd(1_500, "x"));

    const db = openLog(":memory:");
    const profile: DialectProfile = { ...OPENCODE_GO, passBack: "none", governor: { effectiveWindow: 20_000 } };
    const manifest: GraphManifestSpec = {
      id: "ctx-fold-at-compaction",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 40, terminationCondition: { op: "eq", path: "done", value: true } },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };
    let summaries = 0;
    let turn = 0;
    const provider = createStubProvider((req) => {
      if (isSummaryRequest(req)) {
        summaries++;
        return stubTurn({ text: SUMMARY });
      }
      turn++;
      if (summaries > 0) return stubTurn({ text: "all done" });
      if (turn === 3) return stubTurn({ text: "stash", calls: [{ name: "context_fold", args: { seqFrom: 0, seqTo: 12, label: "first reads" } }] });
      return stubTurn({ text: "reading", calls: [{ name: "read_file", args: { path: `big${turn}.txt` } }] });
    });
    const warnings: string[] = [];
    const registry = codeGraphRegistry(effectiveCodeGraph(parseCodeGraph("cfg", { historyTools: true, contextTools: true }, warnings), undefined));
    const out = await runGraph(db, "ctx", manifest, { mode: "build", projectRoot: root, stateDir, provider, profile, registry });
    expect(out.status).toBe("succeeded");
    expect(summaries).toBeGreaterThan(0);

    const events = readRun(db, "ctx");
    const foldResult = events.find((e) => e.kind === "tool.result" && P(e).tool === "context_fold")!;
    expect((P(foldResult).output as { queued: boolean }).queued).toBe(true);
    const foldRewrite = events.find((e) => e.kind === "transcript.rewrite" && P(e).kind === "fold")!;
    expect(foldRewrite.seq).toBeGreaterThan(foldResult.seq);
    const modelTurnsBetween = events.filter(
      (e) => e.kind === "model.request" && e.seq > foldResult.seq && e.seq < foldRewrite.seq && P(e).purpose !== "summary",
    );
    expect(modelTurnsBetween.length).toBeGreaterThan(0);
    const compacted = events.find((e) => e.kind === "governor.compacted" && e.seq > foldRewrite.seq)!;
    const steps = P(compacted).steps as { strategy: string; seq?: number }[];
    expect(steps[0]).toMatchObject({ strategy: "stash", seq: foldRewrite.seq });
    expect(steps.some((s) => s.strategy === "summarize")).toBe(true);
    const between = events.filter((e) => e.seq > foldRewrite.seq && e.seq < compacted.seq);
    expect(between.some((e) => e.kind === "model.request" && P(e).purpose !== "summary")).toBe(false);

    const summaryItems = projectedTranscript(db, "ctx")
      .filter((r) => r.item_kind === "summary")
      .map((r) => loadTranscriptItem(db, r.blob_ref));
    expect(summaryItems.some((i) => i.kind === "summary" && i.text.includes(RECALL_POINTER))).toBe(true);
    db.close();
  });
});
