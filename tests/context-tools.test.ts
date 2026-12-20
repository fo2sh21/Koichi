import { describe, expect, test } from "bun:test";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { rewriteTranscript } from "../src/core/transcript.ts";
import { liveRows, maskTranscript } from "../src/context/mask.ts";
import { elide } from "../src/context/spill.ts";
import { codeGraphRegistry } from "../src/tools/code-graph-registry.ts";
import { contextExpandTool, contextListTool } from "../src/tools/context.ts";
import { historyFindTool } from "../src/tools/history.ts";
import { call, userSays } from "./recall-helpers.ts";

type Listed = { folds?: string[]; outputs?: string[] };
type Expanded = { found: boolean; content?: string; total?: number; truncated?: boolean; header?: string };

const failing = `${"line ok\n".repeat(300)}FAIL tests/x.test.ts > parses dates\n  expected 1700000000 received 1699999999\n${"line ok\n".repeat(300)}`;

function seeded() {
  const db = openLog(":memory:");
  startRun(db, "r");
  userSays(db, "r", "fix the date parser");
  const masked = call(db, "r", "c1", "run_cmd", { command: "bun test tests/x.test.ts" }, { exitCode: 1, stdout: failing });
  const live = call(db, "r", "c2", "read_file", { path: "src/date.ts" }, { path: "src/date.ts", content: "export const x = 1;" });
  const spilled = call(db, "r", "c3", "run_cmd", { command: "bun run lint" }, { exitCode: 0, stdout: "lint clean ".repeat(1000) }, elide("lint clean ".repeat(1000), "a".repeat(64)));
  call(db, "r", "c4", "read_file", { path: "src/other.ts" }, { path: "src/other.ts", content: "y" });
  return { db, ctx: { projectRoot: ".", runId: "r", log: db }, masked, live, spilled };
}

describe("context_list and context_expand", () => {
  test("a masked output is found by its text and expanded verbatim", () => {
    const { db, ctx, masked } = seeded();
    try {
      expect(maskTranscript(db, "r", { keepTurns: 1, minChars: 2000 })?.plan.masked).toBe(1);
      expect(liveRows(db, "r").some((r) => r.item.kind === "tool_result" && r.item.content.includes("received 1699999999"))).toBe(false);

      const found = historyFindTool.run({ text: "received 1699999999" }, ctx) as { outputs: string[] };
      expect(found.outputs).toHaveLength(1);
      expect(found.outputs[0]!.startsWith(`#${masked} `)).toBe(true);

      const x = contextExpandTool.run({ handle: `o${masked}`, grep: "received 1699999999" }, ctx) as Expanded;
      expect(x.found).toBe(true);
      expect(x.content).toContain("FAIL tests/x.test.ts > parses dates\n  expected 1700000000 received 1699999999");
      const all = contextExpandTool.run({ handle: `o${masked}` }, ctx) as Expanded;
      expect(all.total).toBeGreaterThan(failing.length);
      expect(all.truncated).toBe(false);
      expect(all.content).toContain(failing);
    } finally {
      db.close();
    }
  });

  test("lists masked, spilled and folded outputs but not live ones", () => {
    const { db, ctx, masked, live, spilled } = seeded();
    try {
      maskTranscript(db, "r", { keepTurns: 1, minChars: 2000 });
      const out = (contextListTool.run({ kind: "outputs" }, ctx) as Listed).outputs!;
      expect(out.find((l) => l.startsWith(`o${masked} `))).toMatch(/^o\d+ masked ~[\d.]+k? tok: run_cmd bun test tests\/x\.test\.ts$/);
      expect(out.some((l) => l.startsWith(`o${live} `))).toBe(false);
      expect(out.some((l) => l.startsWith(`o${spilled} `))).toBe(true);

      const rows = liveRows(db, "r");
      const after = rows.slice(1);
      rewriteTranscript(db, "r", {
        kind: "compaction",
        reason: "test summary",
        supersedes: after.map((r) => ({ seq: r.seq, idx: r.idx })),
        entries: [{ source: "harness", item: { kind: "summary", text: "summary" } }],
      });
      const later = (contextListTool.run({}, ctx) as Listed).outputs!;
      expect(later.find((l) => l.startsWith(`o${masked} `))).toContain(" folded ");
      expect(later.find((l) => l.startsWith(`o${live} `))).toContain(" folded ");
    } finally {
      db.close();
    }
  });

  test("handles stay stable across compactions", () => {
    const { db, ctx } = seeded();
    try {
      const before = contextListTool.run({}, ctx) as Listed;
      maskTranscript(db, "r", { keepTurns: 1, minChars: 2000 });
      const rows = liveRows(db, "r");
      rewriteTranscript(db, "r", {
        kind: "compaction",
        reason: "test summary",
        supersedes: rows.slice(1).map((r) => ({ seq: r.seq, idx: r.idx })),
        entries: [{ source: "harness", item: { kind: "summary", text: "summary" } }],
      });
      const after = contextListTool.run({}, ctx) as Listed;
      expect(after.folds!.map((f) => f.split(" ")[0])).toEqual(before.folds!.map((f) => f.split(" ")[0]));
      const handles = (l: Listed) => (l.outputs ?? []).map((x) => x.split(" ")[0]);
      for (const h of handles(before)) expect(handles(after)).toContain(h);
      const exp1 = contextExpandTool.run({ handle: "f1" }, ctx) as Expanded;
      expect(exp1.found).toBe(true);
      expect(exp1.content).toContain("run_cmd bun test tests/x.test.ts");
    } finally {
      db.close();
    }
  });

  test("unknown or malformed handles are refused without throwing", () => {
    const { db, ctx } = seeded();
    try {
      expect((contextExpandTool.run({ handle: "o99999" }, ctx) as Expanded).found).toBe(false);
      expect((contextExpandTool.run({ handle: "f9" }, ctx) as Expanded).found).toBe(false);
      expect((contextExpandTool.run({ handle: "a".repeat(64) }, ctx) as Expanded).found).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("context tools switch", () => {
  test("on by default, and context tools need history tools", () => {
    const reg = (raw: Record<string, unknown>) => {
      const warnings: string[] = [];
      const r = codeGraphRegistry(effectiveCodeGraph(parseCodeGraph("cfg", raw, warnings), undefined));
      expect(warnings).toEqual([]);
      return r;
    };
    expect(reg({}).tools.has("context_list")).toBe(true);
    expect(reg({ historyTools: false }).tools.has("context_list")).toBe(false);
    expect(reg({ contextTools: false }).tools.has("context_list")).toBe(false);
    const on = reg({ historyTools: true, contextTools: true });
    for (const t of ["context_list", "context_expand", "history_find"]) expect(on.tools.has(t)).toBe(true);
    for (const t of on.tools.values()) if (t.name.startsWith("context_")) expect(t.effectClass).toBe("read");
  });
});

describe("spilled output", () => {
  test("text elided from the middle of a spill is found and expanded", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const body = `${"step ok\n".repeat(400)}middle marker zq7wombat here\n${"step ok\n".repeat(400)}`;
      const shown = elide(body, "b".repeat(64));
      expect(shown).not.toContain("zq7wombat");
      const seq = call(db, "r", "c1", "run_cmd", { command: "bun run build" }, { exitCode: 0, stdout: body }, shown);
      const ctx = { projectRoot: ".", runId: "r", log: db };
      const found = historyFindTool.run({ text: "zq7wombat" }, ctx) as { outputs: string[] };
      expect(found.outputs.map((o) => o.split(" ")[0])).toEqual([`#${seq}`]);
      const x = contextExpandTool.run({ handle: `o${seq}`, grep: "zq7wombat" }, ctx) as Expanded;
      expect(x.content).toContain("middle marker zq7wombat here");
    } finally {
      db.close();
    }
  });
});
