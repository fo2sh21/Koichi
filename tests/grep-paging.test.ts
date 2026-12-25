import { expect, test } from "bun:test";
import { pageText } from "../src/context/fold/history.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { contextExpandTool } from "../src/tools/context.ts";
import { historyExpandTool } from "../src/tools/history.ts";
import { call, userSays } from "./recall-helpers.ts";

interface Page {
  content: string;
  matches: number;
  truncated: boolean;
  nextOffset?: number;
}

const body = Array.from({ length: 30 }, (_, i) => `${"z".repeat(500)}\nNEEDLE_${i}.\n${"q".repeat(500)}\n`).join("\n");

test("following nextOffset shows every match once, with the full count on each page", () => {
  const seen: string[] = [];
  let offset = 0;
  let pages = 0;
  for (;;) {
    const p = pageText(body, 6000, { grep: "NEEDLE_", offset });
    expect(p.matches).toBe(30);
    expect(p.content.length).toBeLessThanOrEqual(6000);
    seen.push(...(p.content.match(/NEEDLE_\d+\./g) ?? []));
    pages++;
    if (p.nextOffset === undefined) {
      expect(p.truncated).toBe(false);
      break;
    }
    expect(p.truncated).toBe(true);
    expect(p.nextOffset).toBeGreaterThan(offset);
    offset = p.nextOffset;
  }
  expect(pages).toBeGreaterThan(1);
  expect(seen).toEqual(Array.from({ length: 30 }, (_, i) => `NEEDLE_${i}.`));
});

test("a window larger than the page is cut and the next page goes on from the cut", () => {
  const text = `${"a".repeat(20)}NEEDLE${"b".repeat(60)}NEEDLE`;
  const first = pageText(text, 40, { grep: "NEEDLE", around: 30 });
  expect(first.matches).toBe(2);
  expect(first.content).toHaveLength(40);
  const next = pageText(text, 200, { grep: "NEEDLE", around: 30, offset: first.nextOffset! });
  expect(next.content).toContain("NEEDLE");
  expect(next.truncated).toBe(false);
});

test("context_expand and history_expand use offset with grep and report the full count", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    userSays(db, "r", "summarize the build log");
    const seq = call(db, "r", "c1", "run_cmd", { command: "node log.mjs" }, { exitCode: 0, stdout: body }, body);
    const ctx = { projectRoot: ".", runId: "r", log: db };
    const late = contextExpandTool.run({ handle: `o${seq}`, grep: "NEEDLE_", offset: 29_000 }, ctx) as Page;
    expect(late.content).toContain("NEEDLE_29.");
    expect(late.content).not.toContain("NEEDLE_0.");
    expect(late.matches).toBe(30);

    const ev = appendEvent(db, "r", "tool.result", { tool: "run_cmd", ok: true, output: { stdout: body } }, { actor: "kernel" }).seq;
    const first = historyExpandTool.run({ seq: ev, grep: "NEEDLE_" }, ctx) as Page;
    expect(first.matches).toBe(30);
    expect(first.truncated).toBe(true);
    const second = historyExpandTool.run({ seq: ev, grep: "NEEDLE_", offset: first.nextOffset! }, ctx) as Page;
    expect(second.content).not.toContain("NEEDLE_0.");
    expect(second.content).toContain("NEEDLE_");
  } finally {
    db.close();
  }
});
