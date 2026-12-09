import { describe, expect, test } from "bun:test";
import { chainHistory, historyCards, segment } from "../src/context/fold/chain.ts";
import { buildFoldCard } from "../src/context/fold/index-build.ts";
import { mergeCards } from "../src/context/fold/merge.ts";
import { renderCard } from "../src/context/fold/render.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { contextExpandTool, contextListTool } from "../src/tools/context.ts";
import { historyExpandTool } from "../src/tools/history.ts";

type Db = ReturnType<typeof openLog>;

function cmd(db: Db, command: string, exitCode: number): number {
  const p = appendEvent(db, "r", "tool.proposed", { tool: "run_cmd", args: { command } }, { actor: "model" });
  return appendEvent(db, "r", "tool.result", { tool: "run_cmd", proposalId: p.id, output: { exitCode } }, { actor: "kernel" }).seq;
}

describe("fold of folds", () => {
  test("under the cap the cards are the plain per-fold cards", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      for (let i = 0; i < 25; i++) cmd(db, `bun test part${i}`, i % 3);
      const h = chainHistory(db, "r");
      const plain = segment(h.events).map((f, i) => renderCard(buildFoldCard(f), `f${i + 1}`)).join("\n\n");
      expect(historyCards(h)).toBe(plain);
      expect(plain.startsWith("[fold f1 seq ")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("over the cap the oldest cards merge, superseded reruns drop, and every line keeps its #seq", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const firstRun = cmd(db, `bun test ${"tests/long-name-".repeat(6)}a.test.ts`, 1);
      for (let i = 0; i < 400; i++) cmd(db, `bun test ${"tests/long-name-".repeat(6)}${i % 20}.test.ts`, i % 2);
      const lastRun = cmd(db, `bun test ${"tests/long-name-".repeat(6)}a.test.ts`, 0);
      const h = chainHistory(db, "r");
      const folds = segment(h.events).length;
      const cards = historyCards(h);
      expect(cards.length).toBeLessThanOrEqual(8_000 + 200);
      expect(cards).toMatch(/^\[fold f1-\d+ seq 0-\d+/);
      const merged = cards.split("\n\n")[0]!.split("\n").slice(1);
      expect(merged.length).toBe(21);
      expect(new Set(merged.map((l) => l.slice(l.indexOf(" bun test")))).size).toBe(21);
      expect(cards).toContain(`[fold f${folds} seq `);
      expect(cards).toContain(`#${firstRun} `);
      expect(cards).toContain(`#${lastRun} cmd exit=0`);
      for (const line of cards.split("\n").filter((l) => !l.startsWith("[fold") && l.length > 0)) {
        const seq = Number(/^#(\d+) /.exec(line)![1]);
        expect(historyExpandTool.run({ seq }, { projectRoot: ".", runId: "r", log: db })).toMatchObject({ found: true, kind: "tool.result" });
      }
    } finally {
      db.close();
    }
  });

  test("a merged card unions its parts and spans their seq and checkpoint ranges", () => {
    const a = { seqFrom: 1, seqTo: 9, step: "one", checkpointStart: 3, checkpointEnd: 3, entries: [{ kind: "read" as const, seq: 2, path: "a.ts", sha256: "x", truncated: false }] };
    const b = { seqFrom: 10, seqTo: 20, step: null, checkpointStart: 15, checkpointEnd: 18, entries: [{ kind: "read" as const, seq: 12, path: "a.ts", sha256: "y", truncated: false }, { kind: "edit" as const, seq: 14, path: "a.ts", preSha256: "y", postSha256: "z" }] };
    const m = mergeCards([a, b]);
    expect(m).toMatchObject({ seqFrom: 1, seqTo: 20, step: "one", checkpointStart: 3, checkpointEnd: 18 });
    expect(m.entries.map((e) => e.seq)).toEqual([12, 14]);
  });
});

describe("fold of folds in a long varied run", () => {
  test("recent cards survive and the merged card is trimmed to fit", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      for (let i = 0; i < 400; i++) cmd(db, `bun test ${"tests/distinct-".repeat(4)}${i}.test.ts`, i % 2);
      const h = chainHistory(db, "r");
      const folds = segment(h.events).length;
      const parts = historyCards(h).split("\n\n");
      expect(parts.join("\n\n").length).toBeLessThanOrEqual(8_000);
      expect(parts[0]).toMatch(/^\[fold f1-\d+ seq 0-\d+[^\n]*\n\(\d+ older entries of f1-\d+ not shown; history_find searches them\)\n#\d+ /);
      expect(parts.length).toBeGreaterThan(3);
      expect(parts.at(-1)).toContain(`[fold f${folds} seq `);
      for (let k = 1; k < parts.length; k++) expect(parts[k]!.startsWith(`[fold f${folds - parts.length + 1 + k} seq `)).toBe(true);
    } finally {
      db.close();
    }
  });
});

describe("context_list over merged cards", () => {
  test("shows each merged group with its member handles, and the group expands", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      for (let i = 0; i < 400; i++) cmd(db, `bun test ${"tests/distinct-".repeat(4)}${i}.test.ts`, i % 2);
      const ctx = { projectRoot: ".", runId: "r", log: db };
      const listed = contextListTool.run({ kind: "folds" }, ctx) as { merged?: string[] };
      expect(listed.merged).toHaveLength(1);
      const m = /^f1-(\d+) seq 0-\d+: (.+)$/.exec(listed.merged![0]!)!;
      const n = Number(m[1]);
      expect(m[2]!.split(" ")).toEqual(Array.from({ length: n }, (_, k) => `f${k + 1}`));
      const x = contextExpandTool.run({ handle: `f1-${n}` }, ctx) as { found: boolean; content: string };
      expect(x.found).toBe(true);
      expect(x.content).toContain("distinct-0.test.ts");
    } finally {
      db.close();
    }
  });
});
