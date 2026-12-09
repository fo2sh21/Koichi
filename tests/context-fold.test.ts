import { describe, expect, test } from "bun:test";
import { openLog, startRun } from "../src/core/event-log.ts";
import { pairToolResults } from "../src/core/transcript.ts";
import { liveRows } from "../src/context/mask.ts";
import { applyStashes } from "../src/context/recall/stash.ts";
import { contextExpandTool, contextFoldTool, contextListTool } from "../src/tools/context.ts";
import { call, userSays, type Db } from "./recall-helpers.ts";

type Listed = { folds?: string[]; outputs?: string[] };

function setup() {
  const db = openLog(":memory:");
  startRun(db, "r");
  userSays(db, "r", "make the parser accept ISO weeks");
  const a = call(db, "r", "c1", "read_file", { path: "src/parse.ts" }, { path: "src/parse.ts", content: "function parseWeek() { /* original body */ }" });
  const b = call(db, "r", "c2", "run_cmd", { command: "bun test parse" }, { exitCode: 1, stdout: "parse.test.ts:12 expected W01 got W1" });
  const c = call(db, "r", "c3", "run_cmd", { command: "bun run lint" }, { exitCode: 0, stdout: "lint ok" });
  return { db, ctx: { projectRoot: ".", runId: "r", log: db }, a, b, c };
}

function requestFold(db: Db, ctx: object, id: string, args: Record<string, unknown>): string {
  const out = contextFoldTool.run(args, ctx as never) as { queued: boolean; handle: string };
  expect(out.queued).toBe(true);
  call(db, "r", id, "context_fold", args, out);
  return out.handle;
}

const texts = (db: Db) => liveRows(db, "r").map((r) => JSON.stringify(r.item));

describe("context_fold", () => {
  test("a fold request changes nothing until the compaction point, then stubs whole call groups", () => {
    const { db, ctx, a, b } = setup();
    try {
      const handle = requestFold(db, ctx, "c4", { seqFrom: a, seqTo: b + 1, label: "explored parseWeek" });
      expect(handle).toBe(`s${a}-${b + 1}`);
      call(db, "r", "c5", "read_file", { path: "src/week.ts" }, { path: "src/week.ts", content: "w" });
      const before = texts(db);
      expect(before.join("\n")).toContain("original body");
      expect(before.join("\n")).not.toContain("[stashed ");

      const res = applyStashes(db, "r");
      expect(res.folded).toBe(1);
      const live = liveRows(db, "r");
      const items = live.map((r) => r.item);
      const all = texts(db).join("\n");
      expect(all).not.toContain("original body");
      expect(all).not.toContain("expected W01");
      expect(all).toContain("lint ok");
      const note = items.find((i) => i.kind === "note");
      expect(note?.kind === "note" && note.text).toContain(`[stashed ${handle}: explored parseWeek; 2 tool calls (read_file, run_cmd)`);
      expect(items[0]!.kind).toBe("user_text");
      const pairing = pairToolResults(items);
      expect(pairing.droppedOrphans).toBe(0);
      expect(pairing.synthesized).toEqual([]);

      const x = contextExpandTool.run({ handle }, ctx) as { found: boolean; content: string };
      expect(x.found).toBe(true);
      expect(x.content).toContain("original body");
      expect(x.content).toContain("parse.test.ts:12 expected W01 got W1");
      expect(x.content).toContain("-> read_file");

      expect(applyStashes(db, "r")).toEqual({ folded: 0, refolded: 0 });
    } finally {
      db.close();
    }
  });

  test("an output handle is stubbed in place and handles survive the fold", () => {
    const { db, ctx, c } = setup();
    try {
      const listed = contextListTool.run({}, ctx) as Listed;
      requestFold(db, ctx, "c4", { handle: `o${c}`, label: "lint passed" });
      call(db, "r", "c5", "read_file", { path: "src/week.ts" }, { path: "src/week.ts", content: "w" });
      applyStashes(db, "r");
      const r3 = liveRows(db, "r").find((r) => r.item.kind === "tool_result" && r.item.toolCallId === "c3")!;
      expect(r3.item.kind === "tool_result" && r3.item.content).toBe(`[stashed output o${c}: lint passed. context_expand("o${c}") shows it verbatim.]`);
      const after = contextListTool.run({}, ctx) as Listed;
      expect(after.outputs).toContain(`o${c} folded ~${Math.ceil("exitCode: 0\nstdout: lint ok".length / 4)} tok: run_cmd bun run lint`);
      expect(after.folds!.map((f) => f.split(" ")[0])).toEqual(listed.folds!.map((f) => f.split(" ")[0]));
      expect((contextExpandTool.run({ handle: `o${c}` }, ctx) as { content: string }).content).toContain("lint ok");
    } finally {
      db.close();
    }
  });

  test("expansions are refolded at the compaction point, except in the latest turn", () => {
    const { db, ctx, a } = setup();
    try {
      const x1 = contextExpandTool.run({ handle: `o${a}` }, ctx);
      call(db, "r", "c4", "context_expand", { handle: `o${a}` }, x1);
      call(db, "r", "c5", "run_cmd", { command: "ls" }, { exitCode: 0, stdout: "src" });
      const x2 = contextExpandTool.run({ handle: `o${a}` }, ctx);
      call(db, "r", "c6", "context_expand", { handle: `o${a}` }, x2);
      const res = applyStashes(db, "r");
      expect(res).toMatchObject({ folded: 0, refolded: 1 });
      const byId = new Map(liveRows(db, "r").flatMap((r) => (r.item.kind === "tool_result" ? [[r.item.toolCallId, r.item.content]] : [])));
      expect(byId.get("c4")).toBe(`[stashed expansion context_expand o${a}; call it again to see it.]`);
      expect(byId.get("c6")).toContain("original body");
    } finally {
      db.close();
    }
  });

  test("bad requests are refused and never queued", () => {
    const { db, ctx } = setup();
    try {
      expect(contextFoldTool.validate({ label: "x" }, ".")).not.toBeNull();
      expect(contextFoldTool.validate({ handle: "f1", seqFrom: 1, seqTo: 2, label: "x" }, ".")).not.toBeNull();
      expect(contextFoldTool.run({ handle: "o99999", label: "x" }, ctx)).toMatchObject({ queued: false });
      expect(contextFoldTool.run({ handle: "f9", label: "x" }, ctx)).toMatchObject({ queued: false });
      expect(contextFoldTool.run({ seqFrom: 9, seqTo: 3, label: "x" }, ctx)).toMatchObject({ queued: false });
      expect(applyStashes(db, "r")).toEqual({ folded: 0, refolded: 0 });
    } finally {
      db.close();
    }
  });
});
