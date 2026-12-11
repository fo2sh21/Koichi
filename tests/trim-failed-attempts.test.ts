import { describe, expect, test } from "bun:test";
import type { LiveRow } from "../src/context/mask.ts";
import { STASH_MARK } from "../src/context/recall/handles.ts";
import {
  CLEAN_MARK,
  planFailedAttempts,
  type FailedAttemptInfo,
} from "../src/context/trim/failed-attempts.ts";
import { STALE_READ_MARK } from "../src/context/trim/stale-reads.ts";

function assistantRow(seq: number, idx: number, calls: { id: string; name: string; args: unknown }[]): LiveRow {
  return {
    seq,
    idx,
    source: "model",
    blobRef: `b${seq}-${idx}`,
    item: { kind: "assistant", text: "", reasoning: [], toolCalls: calls.map((c) => ({ id: c.id, idGenerated: false, name: c.name, args: c.args })) },
  };
}

function resultRow(seq: number, idx: number, callId: string, content: string, ok = true): LiveRow {
  return {
    seq,
    idx,
    source: "tool",
    blobRef: `b${seq}-${idx}`,
    item: { kind: "tool_result", toolCallId: callId, ok, content },
  };
}

function byCallOf(pairs: [string, number][]): Map<string, number> {
  return new Map(pairs);
}

const big = (s: string): string => `${s} ${"x".repeat(2000)}`;

describe("failed attempts planner", () => {
  test("cmd note carries verbatim error, exit and both seqs", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "run_cmd", args: { command: "bun test" } }]),
      resultRow(2, 0, "c1", big("boom output")),
      assistantRow(3, 0, [{ id: "c2", name: "run_cmd", args: { command: "bun test" } }]),
      resultRow(4, 0, "c2", big("ok output")),
    ];
    const all: FailedAttemptInfo[] = [
      { seq: 10, tool: "run_cmd", ok: false, command: "bun test", exitCode: 1, errorLine: "error: boom" },
      { seq: 20, tool: "run_cmd", ok: true, command: "bun test", exitCode: 0 },
    ];
    const out = planFailedAttempts(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true });
    expect(out.stubs).toHaveLength(1);
    expect(out.stubs[0]!.note).toBe("[Failed attempt cleaned: run_cmd bun test failed (exit 1): error: boom; fixed at #20. history_expand(10) shows it.]");
    expect(out.collapses).toHaveLength(1);
    expect(out.collapses[0]).toEqual({ start: 0, end: 1, text: out.stubs[0]!.note });
  });

  test("no expand tool shortens the tail, unknown exit drops the suffix", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "run_cmd", args: { command: "bun test" } }]),
      resultRow(2, 0, "c1", big("boom output")),
      assistantRow(3, 0, [{ id: "c2", name: "run_cmd", args: { command: "bun test" } }]),
      resultRow(4, 0, "c2", big("ok output")),
    ];
    const all: FailedAttemptInfo[] = [
      { seq: 10, tool: "run_cmd", ok: false, command: "bun test", exitCode: null, errorLine: "spawn bun ENOENT" },
      { seq: 20, tool: "run_cmd", ok: true, command: "bun test", exitCode: 0 },
    ];
    const out = planFailedAttempts(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: false });
    expect(out.stubs).toHaveLength(1);
    expect(out.stubs[0]!.note).toBe("[Failed attempt cleaned: run_cmd bun test failed: spawn bun ENOENT; fixed at #20.]");
  });

  test("edit note has no exit suffix", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "edit_file", args: { path: "a.txt" } }]),
      resultRow(2, 0, "c1", big("old text not found")),
      assistantRow(3, 0, [{ id: "c2", name: "edit_file", args: { path: "a.txt" } }]),
      resultRow(4, 0, "c2", big("edited")),
    ];
    const all: FailedAttemptInfo[] = [
      { seq: 10, tool: "edit_file", ok: false, path: "a.txt", errorLine: "old text not found" },
      { seq: 20, tool: "edit_file", ok: true, path: "a.txt" },
    ];
    const out = planFailedAttempts(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true });
    expect(out.stubs).toHaveLength(1);
    expect(out.stubs[0]!.note).toBe("[Failed attempt cleaned: edit_file a.txt failed: old text not found; fixed at #20. history_expand(10) shows it.]");
  });

  test("unfixed, earlier-only and short replacements never stub", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "run_cmd", args: { command: "bun test" } }]),
      resultRow(2, 0, "c1", big("boom output")),
      assistantRow(3, 0, [{ id: "c2", name: "run_cmd", args: { command: "bun test" } }]),
      resultRow(4, 0, "c2", big("ok output")),
    ];
    const failed: FailedAttemptInfo = { seq: 20, tool: "run_cmd", ok: false, command: "bun test", exitCode: 1, errorLine: "error: late" };
    const earlyPass: FailedAttemptInfo = { seq: 5, tool: "run_cmd", ok: true, command: "bun test", exitCode: 0 };
    const latePass: FailedAttemptInfo = { seq: 30, tool: "run_cmd", ok: true, command: "bun test", exitCode: 0 };
    expect(planFailedAttempts(rows, [failed], byCallOf([["c1", 20]]), { expandTool: true }).stubs).toEqual([]);
    expect(planFailedAttempts(rows, [earlyPass, failed], byCallOf([["c1", 20], ["c2", 5]]), { expandTool: true }).stubs).toEqual([]);
    expect(planFailedAttempts(rows, [failed, latePass], byCallOf([["c1", 20], ["c2", 30]]), { expandTool: true }).stubs).toHaveLength(1);
  });

  test("a short result with a long group still collapses without a stub", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "edit_file", args: { path: "a.txt", old_string: "x".repeat(3000) } }]),
      resultRow(2, 0, "c1", "no match", false),
      assistantRow(3, 0, [{ id: "c2", name: "edit_file", args: { path: "a.txt" } }]),
      resultRow(4, 0, "c2", big("edited")),
    ];
    const all: FailedAttemptInfo[] = [
      { seq: 10, tool: "edit_file", ok: false, path: "a.txt", errorLine: "no match" },
      { seq: 20, tool: "edit_file", ok: true, path: "a.txt" },
    ];
    const out = planFailedAttempts(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true });
    expect(out.stubs).toEqual([]);
    expect(out.collapses).toHaveLength(1);
    expect(out.collapses[0]!.text).toBe("[Failed attempt cleaned: edit_file a.txt failed: no match; fixed at #20. history_expand(10) shows it.]");
    const small: LiveRow[] = [
      assistantRow(5, 0, [{ id: "c3", name: "edit_file", args: { path: "a.txt" } }]),
      resultRow(6, 0, "c3", "no match", false),
      assistantRow(7, 0, [{ id: "c4", name: "edit_file", args: { path: "a.txt" } }]),
      resultRow(8, 0, "c4", big("edited")),
    ];
    const smallAll: FailedAttemptInfo[] = [
      { seq: 30, tool: "edit_file", ok: false, path: "a.txt", errorLine: "no match" },
      { seq: 40, tool: "edit_file", ok: true, path: "a.txt" },
    ];
    const smallOut = planFailedAttempts(small, smallAll, byCallOf([["c3", 30], ["c4", 40]]), { expandTool: true });
    expect(smallOut.stubs).toEqual([]);
    expect(smallOut.collapses).toEqual([]);
  });

  test("skip rules: synthetic, masked and already-marked rows", () => {
    const mk = (content: string, extra?: Record<string, unknown>): LiveRow[] => [
      assistantRow(1, 0, [{ id: "c1", name: "run_cmd", args: { command: "bun test" } }]),
      { ...resultRow(2, 0, "c1", content), item: { kind: "tool_result", toolCallId: "c1", ok: true, content, ...extra } },
      assistantRow(3, 0, [{ id: "c2", name: "run_cmd", args: { command: "bun test" } }]),
      resultRow(4, 0, "c2", big("ok output")),
    ];
    const all: FailedAttemptInfo[] = [
      { seq: 10, tool: "run_cmd", ok: false, command: "bun test", exitCode: 1, errorLine: "error: boom" },
      { seq: 20, tool: "run_cmd", ok: true, command: "bun test", exitCode: 0 },
    ];
    const byCall = byCallOf([["c1", 10], ["c2", 20]]);
    const opts = { expandTool: true };
    expect(planFailedAttempts(mk(big("x"), { synthetic: true }), all, byCall, opts).stubs).toEqual([]);
    expect(planFailedAttempts(mk(big("x"), { masked: { tool: "run_cmd", args: {}, chars: 2001, blobRef: "y" } }), all, byCall, opts).stubs).toEqual([]);
    for (const mark of [STASH_MARK, STALE_READ_MARK, CLEAN_MARK]) {
      expect(planFailedAttempts(mk(`${mark}old] ${"x".repeat(2000)}`), all, byCall, opts).stubs).toEqual([]);
    }
  });
});
