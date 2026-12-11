import { describe, expect, test } from "bun:test";
import { chainHistory, historyCardGroups, historyCards } from "../src/context/fold/chain.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { historyExpandTool, historyFindTool } from "../src/tools/history.ts";

type Db = ReturnType<typeof openLog>;

function cmdOut(db: Db, command: string, output: string, exitCode: number): number {
  const p = appendEvent(db, "r", "tool.proposed", { tool: "run_cmd", args: { command } }, { actor: "model" });
  return appendEvent(db, "r", "tool.result", { tool: "run_cmd", proposalId: p.id, output: { exitCode, output } }, { actor: "kernel" }).seq;
}

function readOut(db: Db, path: string, content: string): number {
  const p = appendEvent(db, "r", "tool.proposed", { tool: "read_file", args: { path } }, { actor: "model" });
  return appendEvent(db, "r", "tool.result", { tool: "read_file", proposalId: p.id, output: { path, content } }, { actor: "kernel" }).seq;
}

const LONG = "tests/long-name-".repeat(6);

describe("fold-merge recall", () => {
  test("superseded run_cmd stays recoverable", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const target = `bun test ${LONG}a.test.ts`;
      const firstRun = cmdOut(db, target, "recall-first-cmd-output-AAA", 1);
      const secondRun = cmdOut(db, target, "recall-second-cmd-output-BBB", 0);
      for (let i = 0; i < 400; i++) cmdOut(db, `bun test ${LONG}${i % 20}.test.ts`, `recall-filler-cmd-${i}`, i % 2);
      const h = chainHistory(db, "r");
      const cards = historyCards(h);
      expect(cards).toMatch(/^\[fold f1-\d+ seq 0-\d+/);
      expect(cards).not.toContain(`#${firstRun} `);
      expect(cards).toContain(`#${secondRun} `);
      const ctx = { projectRoot: ".", runId: "r", log: db };
      const bySeq = historyFindTool.run({ kind: "cmd", seqFrom: firstRun, seqTo: firstRun }, ctx) as { matches: string[] };
      expect(bySeq.matches.join("\n")).toContain(`#${firstRun} `);
      const byText = historyFindTool.run({ kind: "cmd", text: "recall-first-cmd-output-AAA" }, ctx) as {
        matches: string[];
        outputs: string[];
      };
      expect(byText.outputs.join("\n")).toContain(`#${firstRun} `);
      const x = historyExpandTool.run({ seq: firstRun }, ctx) as { found: boolean; kind: string; content: string };
      expect(x.found).toBe(true);
      expect(x.kind).toBe("tool.result");
      expect(x.content).toContain("recall-first-cmd-output-AAA");
    } finally {
      db.close();
    }
  });

  test("superseded read_file stays recoverable", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const path = "src/target-recall.ts";
      const firstRead = readOut(db, path, "recall-first-read-content-AAA");
      const secondRead = readOut(db, path, "recall-second-read-content-BBB");
      for (let i = 0; i < 400; i++) cmdOut(db, `bun test ${LONG}${i % 20}.test.ts`, `recall-filler-cmd-${i}`, i % 2);
      const h = chainHistory(db, "r");
      const cards = historyCards(h);
      expect(cards).toMatch(/^\[fold f1-\d+ seq 0-\d+/);
      expect(cards).not.toContain(`#${firstRead} `);
      expect(cards).toContain(`#${secondRead} `);
      const ctx = { projectRoot: ".", runId: "r", log: db };
      const found = historyFindTool.run({ kind: "read", path }, ctx) as { matches: string[] };
      expect(found.matches.join("\n")).toContain(`#${firstRead} `);
      expect(found.matches.join("\n")).toContain(`#${secondRead} `);
      const x = historyExpandTool.run({ seq: firstRead }, ctx) as { found: boolean; kind: string; content: string };
      expect(x.found).toBe(true);
      expect(x.kind).toBe("tool.result");
      expect(x.content).toContain("recall-first-read-content-AAA");
    } finally {
      db.close();
    }
  });

  test("trimmed older entries stay recoverable", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const prefix = "tests/distinct-".repeat(4);
      const seqs: number[] = [];
      for (let i = 0; i < 400; i++) seqs.push(cmdOut(db, `bun test ${prefix}${i}.test.ts`, `recall-trim-marker-${i}-ZZZ`, i % 2));
      const h = chainHistory(db, "r");
      const cards = historyCards(h);
      const note = /\((\d+) older entries of (f1-\d+) not shown; history_find searches them\)/.exec(cards);
      expect(note).not.toBeNull();
      const drop = Number(note![1]);
      expect(drop).toBeGreaterThan(0);
      const head = historyCardGroups(h)[0]!;
      expect(`f${head.from}-${head.to}`).toBe(note![2]);
      const hidden = head.card.entries.slice(0, drop);
      expect(hidden).toHaveLength(drop);
      const ctx = { projectRoot: ".", runId: "r", log: db };
      const markerOf = new Map(seqs.map((s, i) => [s, `recall-trim-marker-${i}-ZZZ`] as const));
      for (const e of hidden) {
        expect(cards).not.toContain(`#${e.seq} `);
        const f = historyFindTool.run({ kind: "cmd", seqFrom: e.seq, seqTo: e.seq }, ctx) as { matches: string[] };
        expect(f.matches.join("\n")).toContain(`#${e.seq} `);
        const x = historyExpandTool.run({ seq: e.seq }, ctx) as { found: boolean; kind: string; content: string };
        expect(x.found).toBe(true);
        expect(x.kind).toBe("tool.result");
        expect(x.content).toContain(markerOf.get(e.seq)!);
      }
    } finally {
      db.close();
    }
  });
});
