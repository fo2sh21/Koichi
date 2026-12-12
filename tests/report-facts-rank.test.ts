import { describe, expect, test } from "bun:test";
import { benchLines, recallValues } from "../evals/graph/tasks/harness/ctx-recall-bench/recall.ts";
import { reportFacts } from "../src/context/fold/report-facts.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { liveRows, maskTranscript } from "../src/context/mask.ts";
import { call, userSays } from "./recall-helpers.ts";

const v = recallValues("ws-rank-a");
const lines = benchLines(v, Buffer.alloc(32, 3));
const bottom = [...lines.slice(0, 6), ...lines.slice(9), ...lines.slice(6, 9)].join("\n");
const namedHints = "p95_us for spill-json/large, allocs for jcs/nested-64, p50_us for mask/keep-recent-200";

describe("report-facts rank", () => {
  test("hinted bottom rows are kept last in position order", () => {
    const facts = reportFacts(bottom, 8, namedHints);
    expect(facts.length).toBe(8);
    const spill = facts.find((f) => f.startsWith("spill-json/large"));
    const jcs = facts.find((f) => f.startsWith("jcs/nested-64"));
    const mask = facts.find((f) => f.startsWith("mask/keep-recent-200"));
    expect(spill).toBeDefined();
    expect(jcs).toBeDefined();
    expect(mask).toBeDefined();
    expect(spill!).toContain(v.spillP95);
    expect(jcs!).toContain(v.jcsAllocs);
    expect(mask!).toContain(v.maskP50);
    expect(facts[5]!.startsWith("spill-json/large")).toBe(true);
    expect(facts[6]!.startsWith("jcs/nested-64")).toBe(true);
    expect(facts[7]!.startsWith("mask/keep-recent-200")).toBe(true);
  });

  test("empty and irrelevant hints match baseline without targets", () => {
    const base = reportFacts(bottom);
    expect(base).toEqual(reportFacts(bottom, 8, ""));
    expect(base).toEqual(reportFacts(bottom, 8, "nothing relevant"));
    for (const f of base) {
      expect(f.startsWith("spill-json/large")).toBe(false);
      expect(f.startsWith("jcs/nested-64")).toBe(false);
      expect(f.startsWith("mask/keep-recent-200")).toBe(false);
    }
  });

  test("near-miss hints do not promote", () => {
    expect(reportFacts(bottom, 8, "run_cmd tilde/expandx foo")).toEqual(reportFacts(bottom));
  });

  test("more than 8 hinted rows caps at first 8 by position", () => {
    const last10 = lines.slice(-10).map((l) => l.trim().split(/\s{2,}/)[0]!);
    expect(last10.length).toBe(10);
    const facts = reportFacts(bottom, 8, last10.join(", "));
    expect(facts.length).toBe(8);
    const firsts = facts.map((f) => f.split(" ")[0]!);
    for (const k of firsts) expect(last10).toContain(k);
    const byPos = [...last10].sort((a, b) => bottom.indexOf(a) - bottom.indexOf(b)).slice(0, 8);
    expect(firsts).toEqual(byPos);
  });

  test("sentence-final key with trailing period promotes", () => {
    const facts = reportFacts(bottom, 8, "p50_us for mask/keep-recent-200.");
    const mask = facts.find((f) => f.startsWith("mask/keep-recent-200"));
    expect(mask).toBeDefined();
    expect(mask!).toContain(v.maskP50);
  });

  test("dot followed by token char does not promote", () => {
    expect(reportFacts(bottom, 8, "tilde/expand.x")).toEqual(reportFacts(bottom));
  });

  test("masked run_cmd stub keeps conversation-named rows", () => {
    const db = openLog(":memory:");
    try {
      const runId = "r-rank-a";
      startRun(db, runId);
      userSays(db, runId, `compare ${namedHints}`);
      call(db, runId, "c1", "run_cmd", { command: "bun scripts/bench.ts" }, { exitCode: 0, output: bottom });
      const res = maskTranscript(db, runId, { keepTurns: 0, minChars: 500 });
      expect(res).not.toBeNull();
      const toolRows = liveRows(db, runId).filter((r) => r.item.kind === "tool_result");
      expect(toolRows.length).toBe(1);
      const item = toolRows[0]!.item;
      if (item.kind !== "tool_result") throw new Error("unreachable");
      const content = item.content;
      expect(content).toContain("spill-json/large");
      expect(content).toContain(v.spillP95);
      expect(content).toContain("jcs/nested-64");
      expect(content).toContain(v.jcsAllocs);
      expect(content).toContain("mask/keep-recent-200");
      expect(content).toContain(v.maskP50);
      const listed = content.split("Values printed once: ")[1]!.replace(/\.$/, "").split(", ");
      expect(listed.length).toBeLessThanOrEqual(8);
    } finally {
      db.close();
    }
  });

  test("masked run_cmd stub without hints drops bottom rows", () => {
    const db = openLog(":memory:");
    try {
      const runId = "r-rank-b";
      startRun(db, runId);
      userSays(db, runId, "go");
      call(db, runId, "c1", "run_cmd", { command: "bun scripts/bench.ts" }, { exitCode: 0, output: bottom });
      const res = maskTranscript(db, runId, { keepTurns: 0, minChars: 500 });
      expect(res).not.toBeNull();
      const toolRows = liveRows(db, runId).filter((r) => r.item.kind === "tool_result");
      expect(toolRows.length).toBe(1);
      const item = toolRows[0]!.item;
      if (item.kind !== "tool_result") throw new Error("unreachable");
      expect(item.content).not.toContain(v.spillP95);
    } finally {
      db.close();
    }
  });

  test("large markdown table with many hints stays fast", () => {
    const rows: string[] = [];
    const total = 65000;
    for (let n = 0; n < total; n++) rows.push(`| row/case-${n} | ${n % 997} | ${n % 991} |`);
    const out = ["| case | p50 | p95 |", "| --- | --- | --- |", ...rows].join("\n");
    expect(out.length).toBeGreaterThan(1800000);
    const hintLines: string[] = [];
    for (let k = 0; k < 4000; k++) hintLines.push(`please check row/case-${k * 7} and the numbers`);
    const hints = hintLines.join("\n");
    const start = Date.now();
    const facts = reportFacts(out, 8, hints);
    const elapsed = Date.now() - start;
    expect(facts.length).toBe(8);
    expect(elapsed).toBeLessThan(1000);
  });
});
