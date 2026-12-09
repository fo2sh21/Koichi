import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendHandover, buildHandoverSeed } from "../src/core/handover.ts";
import { pairToolResults } from "../src/core/transcript.ts";
import { liveRows } from "../src/context/mask.ts";
import { applyStashes } from "../src/context/recall/stash.ts";
import { contextExpandTool, contextFoldTool, contextListTool } from "../src/tools/context.ts";
import { call, userSays, type Db } from "./recall-helpers.ts";

type Listed = { outputs?: string[]; stashed?: string[] };
const PIN = { snapshotHash: "h", registryVersion: null };

function forked() {
  const db = openLog(":memory:");
  startRun(db, "src");
  userSays(db, "src", "fix the week parser");
  const a = call(db, "src", "c1", "read_file", { path: "src/parse.ts" }, { content: "SOURCE_BODY_TOKEN parseWeek" });
  const b = call(db, "src", "c2", "run_cmd", { command: "bun test" }, { exitCode: 1, stdout: "expected W01" });
  const cut = appendEvent(db, "src", "checkpoint.created", { label: "POST" }, { actor: "kernel" }).seq;
  call(db, "src", "c9", "run_cmd", { command: "after cut" }, { stdout: "AFTER_CUT_TOKEN" });
  startRun(db, "fork");
  appendHandover(db, "fork", "src", buildHandoverSeed(db, "src", cut), PIN, { seq: cut });
  const offset = cut;
  const c = call(db, "fork", "c3", "run_cmd", { command: "bun run lint" }, { stdout: "lint ok" });
  const d = call(db, "fork", "c4", "run_cmd", { command: "bun test again" }, { stdout: "green" });
  return { db, ctx: { projectRoot: ".", runId: "fork", log: db }, a, b, c: offset + c, d: offset + d };
}

function fold(db: Db, ctx: object, id: string, args: Record<string, unknown>) {
  const out = contextFoldTool.run(args, ctx as never) as { queued: boolean; handle: string; span?: string };
  expect(out.queued).toBe(true);
  call(db, "fork", id, "context_fold", args, out);
  return out;
}

describe("context tools across a fork", () => {
  test("outputs carried from the source run are live, expandable and foldable", () => {
    const { db, ctx, a } = forked();
    const listed = contextListTool.run({ kind: "outputs" }, ctx as never) as Listed;
    expect(listed.outputs ?? []).toEqual([]);
    const shown = contextExpandTool.run({ handle: `o${a}` }, ctx as never) as { found: boolean; content: string };
    expect(shown.content).toContain("SOURCE_BODY_TOKEN");
    fold(db, ctx, "f1", { handle: `o${a}`, label: "old parser read" });
    expect(applyStashes(db, "fork").folded).toBe(1);
    const rows = liveRows(db, "fork").map((r) => r.item);
    expect(rows.some((i) => i.kind === "tool_result" && i.content.startsWith(`[stashed output o${a}`))).toBe(true);
    expect(pairToolResults(rows).items.length).toBe(rows.length);
    const after = contextListTool.run({ kind: "outputs" }, ctx as never) as Listed;
    expect(after.outputs?.some((o) => o.startsWith(`o${a} folded`))).toBe(true);
  });

  test("a pre-fork span folds and expands, and never shows the source past the cut", () => {
    const { db, ctx, a, b } = forked();
    const out = fold(db, ctx, "f1", { seqFrom: a - 1, seqTo: b, label: "first attempt" });
    expect(applyStashes(db, "fork").folded).toBe(1);
    expect(liveRows(db, "fork").some((r) => r.item.kind === "note" && r.item.text.includes("first attempt"))).toBe(true);
    const shown = contextExpandTool.run({ handle: out.span! }, ctx as never) as { content: string };
    expect(shown.content).toContain("SOURCE_BODY_TOKEN");
    expect(shown.content).toContain("expected W01");
    expect(shown.content).not.toContain("AFTER_CUT_TOKEN");
  });
});

describe("context_fold targets", () => {
  test("an open-ended range is clamped to what exists when asked", () => {
    const { db, ctx, a, d } = forked();
    const out = fold(db, ctx, "f1", { seqFrom: a - 1, seqTo: 999_999, label: "everything so far" });
    expect(out.span).toBe(`s${a - 1}-${d + 1}`);
    expect(out.handle).toBe(out.span!);
    for (let i = 0; i < 3; i++) call(db, "fork", `late${i}`, "run_cmd", { command: `late ${i}` }, { stdout: `LATE_${i}` });
    applyStashes(db, "fork");
    const live = JSON.stringify(liveRows(db, "fork").map((r) => r.item));
    expect(live).toContain("LATE_0");
    expect(live).toContain("LATE_1");
  });

  test("a range wholly in the future is refused", () => {
    const { ctx, d } = forked();
    const out = contextFoldTool.run({ seqFrom: d + 50, seqTo: d + 60, label: "x" }, ctx as never) as { queued: boolean };
    expect(out.queued).toBe(false);
  });

  test("context_list shows agent stashes as pending, then applied", () => {
    const { db, ctx, a, b } = forked();
    fold(db, ctx, "f1", { seqFrom: a - 1, seqTo: b, label: "first attempt" });
    const before = contextListTool.run({}, ctx as never) as Listed;
    expect(before.stashed).toEqual([`s${a - 1}-${b} pending: first attempt`]);
    applyStashes(db, "fork");
    const after = contextListTool.run({}, ctx as never) as Listed;
    expect(after.stashed).toEqual([`s${a - 1}-${b} applied: first attempt`]);
  });
});
