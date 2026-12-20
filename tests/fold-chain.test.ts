import { describe, expect, test } from "bun:test";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { appendHistoryCards, chainHistory, historyCards, stripHistoryCards } from "../src/context/fold/chain.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { historyExpandTool, historyFindTool } from "../src/tools/history.ts";

function result(db: ReturnType<typeof openLog>, runId: string, tool: string, output: Record<string, unknown>): number {
  return appendEvent(db, runId, "tool.result", { tool, output }, { actor: "kernel" }).seq;
}

describe("fold history across a fork", () => {
  test("reads the source run only before the cut and continues seqs", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "src");
      const a = result(db, "src", "run_cmd", { exitCode: 1, stdout: "early failure" });
      const cut = appendEvent(db, "src", "checkpoint.created", { label: "POST" }, { actor: "kernel" }).seq;
      result(db, "src", "run_cmd", { exitCode: 0, stdout: "recorded answer after the cut" });
      startRun(db, "fork");
      appendEvent(db, "fork", "session.handover", { fromRunId: "src", cut: { seq: cut } }, { actor: "kernel" });
      result(db, "fork", "history_find", { matches: [] });
      const f = result(db, "fork", "run_cmd", { exitCode: 0, stdout: "fork work" });

      const h = chainHistory(db, "fork");
      const text = h.events.map((e) => e.payload).join("\n");
      expect(text).toContain("early failure");
      expect(text).toContain("fork work");
      expect(text).not.toContain("recorded answer after the cut");
      expect(text).not.toContain("history_find");
      expect(h.events.find((e) => e.payload.includes("early failure"))!.seq).toBe(a);
      expect(h.events.find((e) => e.payload.includes("fork work"))!.seq).toBe(cut + f);
      expect(new Set(h.events.map((e) => e.seq)).size).toBe(h.events.length);

      const ctx = { projectRoot: ".", runId: "fork", log: db };
      expect(historyExpandTool.run({ seq: a }, ctx)).toMatchObject({ found: true, seq: a });
      expect(historyExpandTool.run({ seq: cut + 1 }, ctx)).toMatchObject({ found: false });
      expect((historyFindTool.run({ kind: "cmd" }, ctx) as { matches: string[] }).matches).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  test("cards are appended to a summary and stripped before re-summarizing", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      result(db, "r", "run_cmd", { exitCode: 2 });
      const cards = historyCards(chainHistory(db, "r"));
      expect(cards).toContain("cmd exit=2");
      const withCards = appendHistoryCards("summary text", cards);
      expect(withCards).toContain("<fold-cards>");
      expect(stripHistoryCards(withCards)).toBe("summary text");
      expect(appendHistoryCards("summary text", "")).toBe("summary text");
    } finally {
      db.close();
    }
  });
});

describe("history tools switch", () => {
  test("on by default, off with codeGraph.historyTools false", () => {
    const on = codeGraphRegistry(effectiveCodeGraph(undefined, undefined));
    expect(on.tools.has("history_find")).toBe(true);
    expect(on.tools.has("history_expand")).toBe(true);
    const warnings: string[] = [];
    const off = codeGraphRegistry(effectiveCodeGraph(parseCodeGraph("cfg", { historyTools: false }, warnings), undefined));
    expect(warnings).toEqual([]);
    expect(off.tools.has("history_find")).toBe(false);
    expect([...on.tools.keys()].filter((k) => !k.startsWith("history_") && !k.startsWith("context_"))).toEqual([...off.tools.keys()]);
  });
});
