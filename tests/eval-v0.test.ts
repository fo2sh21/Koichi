import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogEvent } from "../src/core/event-log.ts";
import { fixtureDir, goldMarker, kindOf, loadCorpus, scoreFinal, selectSubset, WANT } from "../evals/v0/corpus.ts";
import { summarize, type TaskResult } from "../evals/v0/metrics.ts";
import { runEval } from "../evals/v0/run.ts";

function fakeFiles(): Map<string, { path: string; summary: string }> {
  return new Map([
    ["F1", { path: "files\\invoices\\acme_Q3_2023.txt", summary: "acme invoice Q3 2023 total 13121" }],
    ["F2", { path: "files\\tickets\\TKT-1020.md", summary: "tracker vpn ticket" }],
  ]);
}

describe("eval v0 gold-marker scoring", () => {
  test("answerable passes only with its marker", () => {
    const files = fakeFiles() as never;
    const read = () => "vendor: acme\nquarter: Q3 2023\ntotal: 13121\n";
    const q = { q: "total?", gold: "F1", no_answer: false };
    expect(goldMarker(q, files, read)).toBe("13121");
    expect(scoreFinal(q, files, "the total is 13121", read)).toBe(true);
    expect(scoreFinal(q, files, "vendor: acme", read)).toBe(false);
  });
  test("no-answer passes only with ABSTAIN", () => {
    const files = fakeFiles() as never;
    const read = () => "";
    const q = { q: "merger?", gold: null, no_answer: true };
    expect(goldMarker(q, files, read)).toBeNull();
    expect(scoreFinal(q, files, "ABSTAIN: nothing found", read)).toBe(true);
    expect(scoreFinal(q, files, "maybe here", read)).toBe(false);
  });
});

describe("eval v0 stratified selection", () => {
  test("returns 60 rows with the legacy per-kind counts", () => {
    const { files, queries } = loadCorpus(fixtureDir());
    const sub = selectSubset(queries, files);
    expect(sub.length).toBe(60);
    const counts: Record<string, number> = {};
    for (const q of sub) {
      const k = kindOf(q, files);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    expect(counts).toEqual({ ...WANT });
  });
});

function modelResponse(seq: number, usage: Record<string, unknown>): LogEvent {
  return {
    id: seq,
    run_id: "r",
    parent_id: null,
    seq,
    ts: "",
    actor: "kernel",
    kind: "model.response",
    payload_v: 1,
    payload: JSON.stringify({ usage }),
    tokens_in: null,
    tokens_out: null,
    cost_usd: null,
  };
}

function toolResult(seq: number): LogEvent {
  return { ...modelResponse(seq, {}), kind: "tool.result", payload: "{}" };
}

describe("eval v0 summary maths", () => {
  test("cost per success, cache hit rate, share over 20", () => {
    const results: TaskResult[] = [
      { id: "a", suite: "corpus", name: "a", success: true, costUsd: 0.01, promptTokens: 100, cacheReadTokens: 25, toolCalls: 2, status: "succeeded" },
      { id: "b", suite: "corpus", name: "b", success: false, costUsd: 0.03, promptTokens: 200, cacheReadTokens: 75, toolCalls: 25, status: "succeeded" },
    ];
    const events = [
      modelResponse(1, { inputTokens: 100, cacheReadTokens: 25, providerCostUsd: 0.01 }),
      modelResponse(2, { inputTokens: 200, cacheReadTokens: 75, providerCostUsd: 0.03 }),
      toolResult(3),
    ];
    const s = summarize(results, events);
    expect(s.total).toBe(2);
    expect(s.successes).toBe(1);
    expect(s.successRate).toBeCloseTo(0.5);
    expect(s.totalCostUsd).toBeCloseTo(0.04);
    expect(s.costPerSuccess).toBeCloseTo(0.04);
    expect(s.cacheHitRatio).toBeCloseTo(100 / 300);
    expect(s.meanToolCalls).toBeCloseTo(13.5);
    expect(s.shareOver20).toBeCloseTo(0.5);
  });
  test("null cost per success with 0 successes", () => {
    const results: TaskResult[] = [
      { id: "a", suite: "corpus", name: "a", success: false, costUsd: 0, promptTokens: 0, cacheReadTokens: 0, toolCalls: 0, status: "skipped" },
    ];
    const s = summarize(results, []);
    expect(s.costPerSuccess).toBeNull();
    expect(s.cacheHitRatio).toBeNull();
  });
  test("budget-skipped tasks are counted apart and leave the rates alone", () => {
    const base = { suite: "corpus" as const, costUsd: 0, promptTokens: 0, cacheReadTokens: 0, toolCalls: 1 };
    const s = summarize([
      { ...base, id: "a", name: "a", success: true, status: "succeeded" },
      { ...base, id: "b", name: "b", success: false, status: "skipped" },
    ], []);
    expect(s.total).toBe(1);
    expect(s.skipped).toBe(1);
    expect(s.successRate).toBe(1);
  });
});

describe("eval v0 stub run", () => {
  test("limit 6 plus golden completes, writes files, golden 5/5, byte-identical rerun", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "lma-eval-test-"));
    try {
      const first = await runEval({ providerSpec: "stub", label: "test", limit: 6, outDir });
      const second = await runEval({ providerSpec: "stub", label: "test", limit: 6, outDir });
      const a = readFileSync(first.jsonPath, "utf8");
      expect(readFileSync(second.jsonPath, "utf8")).toBe(a);
      const report = JSON.parse(a) as { corpusTasks: TaskResult[]; goldenTasks: TaskResult[]; corpus: { total: number }; golden: { successes: number } };
      expect(report.corpus.total).toBe(6);
      expect(report.golden.successes).toBe(5);
      expect(report.goldenTasks.length).toBe(5);
      expect(readFileSync(first.mdPath, "utf8").length).toBeGreaterThan(0);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("eval-v0-scoring", () => {
  describe("eval v0 abstain matches the legacy rule", () => {
    const files = new Map([["F1", { path: "files\\invoices\\acme_Q3_2023.txt", summary: "acme invoice" }]]) as never;
    const read = () => "total: 13121\n";
    test("no-answer accepts leading space and any case", () => {
      const q = { q: "merger?", gold: null, no_answer: true };
      expect(scoreFinal(q, files, "  abstain: nothing found", read)).toBe(true);
    });
    test("an answerable reply that abstains fails even when it quotes the marker", () => {
      const q = { q: "total?", gold: "F1", no_answer: false };
      expect(scoreFinal(q, files, "ABSTAIN: unsure if 13121 is right", read)).toBe(false);
    });
  });

  describe("eval v0 marker match ignores case", () => {
    test("a manuals topic written with a capital still counts", () => {
      const files = new Map([["M1", { path: "files/manuals/console_disk_cleanup.md", summary: "console manual disk cleanup section 33" }]]) as never;
      const q = { q: "Where is disk cleanup configured for console?", gold: "M1", no_answer: false };
      expect(scoreFinal(q, files, "Disk cleanup is in section 33", () => "")).toBe(true);
      expect(scoreFinal(q, files, "Log rotation is in section 33", () => "")).toBe(false);
    });
  });
});
