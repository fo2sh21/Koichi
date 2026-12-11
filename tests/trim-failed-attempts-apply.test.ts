import { describe, expect, test } from "bun:test";
import { compact, measureLive } from "../src/context/compaction.ts";
import { liveRows } from "../src/context/mask.ts";
import { applyFailedAttempts, CLEAN_MARK } from "../src/context/trim/failed-attempts.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { call, userSays, type Db } from "./recall-helpers.ts";

const big = (s: string): string => `${s} ${"x".repeat(2000)}`;

function failCmd(
  db: Db,
  runId: string,
  id: string,
  command: string,
  content: string,
  eventResult: Record<string, unknown>,
  rowOk: boolean,
): number {
  appendTranscript(db, runId, [
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: "run_cmd", args: { command } }] } },
  ]);
  const prop = appendEvent(db, runId, "tool.proposed", { tool: "run_cmd", args: { command } }, { actor: "model" });
  const seq = appendEvent(db, runId, "tool.result", { tool: "run_cmd", proposalId: prop.id, ...eventResult }, { actor: "tool" }).seq;
  appendTranscript(db, runId, [{ source: "tool", item: { kind: "tool_result", toolCallId: id, ok: rowOk, content } }]);
  return seq;
}

function failEdit(db: Db, runId: string, id: string, path: string, error: string): number {
  appendTranscript(db, runId, [
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: "edit_file", args: { path } }] } },
  ]);
  const prop = appendEvent(db, runId, "tool.proposed", { tool: "edit_file", args: { path } }, { actor: "model" });
  const seq = appendEvent(db, runId, "tool.result", { tool: "edit_file", proposalId: prop.id, ok: false, error }, { actor: "tool" }).seq;
  appendTranscript(db, runId, [{ source: "tool", item: { kind: "tool_result", toolCallId: id, ok: false, content: big(error) } }]);
  return seq;
}

const FAILING_CMD = `bun test v1.4.4\nsrc/a.test.ts:\nerror: expect(received).toBe(expected) got 41\n  3 pass\n  1 fail\n${"x".repeat(3000)}`;

describe("failed attempts apply", () => {
  test("failed bun test then the same command exit 0", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      userSays(db, "r", "fix");
      const s1 = failCmd(db, "r", "c1", "bun test", FAILING_CMD, { ok: true, output: { exitCode: 1, output: FAILING_CMD } }, true);
      const s2 = call(db, "r", "c2", "run_cmd", { command: "bun test" }, { exitCode: 0, output: "ok" });
      const seq = applyFailedAttempts(db, "r", { expandTool: true });
      expect(typeof seq).toBe("number");
      const rows = liveRows(db, "r");
      expect(rows.map((r) => r.item.kind)).toEqual(["user_text", "note", "assistant", "tool_result"]);
      const note = rows[1]!.item;
      expect(note.kind).toBe("note");
      const expected = `[Failed attempt cleaned: run_cmd bun test failed (exit 1): error: expect(received).toBe(expected) got 41; fixed at #${s2}. history_expand(${s1}) shows it.]`;
      expect(note.kind === "note" && note.text).toBe(expected);
      const kept = rows[3]!.item;
      expect(kept.kind === "tool_result" && kept.toolCallId).toBe("c2");
      expect(kept.kind === "tool_result" && kept.content).toBe(JSON.stringify({ exitCode: 0, output: "ok" }));
      expect(readRun(db, "r").filter((e) => e.kind === "transcript.rewrite")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("real run_cmd shapes decide failure and fix", () => {
    const split = `running tests\nFAIL src/x.test.ts\n${"x".repeat(3000)}`;
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      userSays(db, "r", "fix");
      failCmd(db, "r", "c1", "bun test", split, { ok: true, output: { exitCode: 1, stdout: "running tests", stderr: `FAIL src/x.test.ts\n${"x".repeat(3000)}` } }, true);
      call(db, "r", "c2", "run_cmd", { command: "bun test" }, { exitCode: 0, output: "ok" });
      expect(typeof applyFailedAttempts(db, "r", { expandTool: true })).toBe("number");
      const note = liveRows(db, "r").find((r) => r.item.kind === "note")!;
      expect(note.item.kind === "note" && note.item.text).toContain("(exit 1): FAIL src/x.test.ts;");
    } finally {
      db.close();
    }
    const errDb = openLog(":memory:");
    try {
      startRun(errDb, "r");
      userSays(errDb, "r", "fix");
      const content = big("spawn failed");
      failCmd(errDb, "r", "c1", "bun test", content, { ok: false, error: "spawn bun ENOENT", output: { exitCode: null } }, false);
      call(errDb, "r", "c2", "run_cmd", { command: "bun test" }, { exitCode: 0, output: "ok" });
      expect(typeof applyFailedAttempts(errDb, "r", { expandTool: false })).toBe("number");
      const note = liveRows(errDb, "r").find((r) => r.item.kind === "note")!;
      expect(note.item.kind === "note" && note.item.text).toContain("failed: spawn bun ENOENT;");
      expect(note.item.kind === "note" && note.item.text).not.toContain("(exit");
    } finally {
      errDb.close();
    }
  });

  test("failed command with no later pass stays, as does a different-command pass", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      userSays(db, "r", "fix");
      failCmd(db, "r", "c1", "bun test", FAILING_CMD, { ok: true, output: { exitCode: 1, output: FAILING_CMD } }, true);
      call(db, "r", "c2", "edit_file", { path: "a.txt" }, { path: "a.txt" });
      expect(applyFailedAttempts(db, "r", { expandTool: true })).toBeUndefined();
      expect(readRun(db, "r").filter((e) => e.kind === "transcript.rewrite")).toHaveLength(0);
    } finally {
      db.close();
    }
    const other = openLog(":memory:");
    try {
      startRun(other, "r");
      userSays(other, "r", "fix");
      failCmd(other, "r", "c1", "bun test", FAILING_CMD, { ok: true, output: { exitCode: 1, output: FAILING_CMD } }, true);
      call(other, "r", "c2", "run_cmd", { command: "bun run lint" }, { exitCode: 0, output: "lint ok" });
      expect(applyFailedAttempts(other, "r", { expandTool: true })).toBeUndefined();
      expect(readRun(other, "r").filter((e) => e.kind === "transcript.rewrite")).toHaveLength(0);
    } finally {
      other.close();
    }
  });

  test("failed edit then a later edit of the same path cleans, another path does not", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      userSays(db, "r", "fix");
      const s1 = failEdit(db, "r", "c1", "a.txt", "old text not found");
      const s2 = call(db, "r", "c2", "edit_file", { path: "a.txt" }, { path: "a.txt" });
      expect(typeof applyFailedAttempts(db, "r", { expandTool: true })).toBe("number");
      const note = liveRows(db, "r").find((r) => r.item.kind === "note")!;
      expect(note.item.kind === "note" && note.item.text).toBe(
        `[Failed attempt cleaned: edit_file a.txt failed: old text not found; fixed at #${s2}. history_expand(${s1}) shows it.]`,
      );
    } finally {
      db.close();
    }
    const other = openLog(":memory:");
    try {
      startRun(other, "r");
      userSays(other, "r", "fix");
      failEdit(other, "r", "c1", "a.txt", "old text not found");
      call(other, "r", "c2", "edit_file", { path: "b.txt" }, { path: "b.txt" });
      expect(applyFailedAttempts(other, "r", { expandTool: true })).toBeUndefined();
      expect(readRun(other, "r").filter((e) => e.kind === "transcript.rewrite")).toHaveLength(0);
    } finally {
      other.close();
    }
  });

  test("short error result with large args still collapses its group", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      userSays(db, "r", "fix");
      const args = { path: "a.txt", old_string: "x".repeat(3000) };
      appendTranscript(db, "r", [
        { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c1", idGenerated: false, name: "edit_file", args }] } },
      ]);
      const prop = appendEvent(db, "r", "tool.proposed", { tool: "edit_file", args }, { actor: "model" });
      const s1 = appendEvent(db, "r", "tool.result", { tool: "edit_file", proposalId: prop.id, ok: false, error: "no match" }, { actor: "tool" }).seq;
      appendTranscript(db, "r", [{ source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: false, content: "no match" } }]);
      const s2 = call(db, "r", "c2", "edit_file", { path: "a.txt" }, { path: "a.txt" });
      expect(typeof applyFailedAttempts(db, "r", { expandTool: true })).toBe("number");
      const rows = liveRows(db, "r");
      expect(rows.map((r) => r.item.kind)).toEqual(["user_text", "note", "assistant", "tool_result"]);
      const note = rows[1]!.item;
      expect(note.kind === "note" && note.text).toBe(
        `[Failed attempt cleaned: edit_file a.txt failed: no match; fixed at #${s2}. history_expand(${s1}) shows it.]`,
      );
    } finally {
      db.close();
    }
  });

  test("a fully failed group collapses, a mixed group keeps its assistant row", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      userSays(db, "r", "fix");
      failCmd(db, "r", "c1", "bun test", FAILING_CMD, { ok: true, output: { exitCode: 1, output: FAILING_CMD } }, true);
      call(db, "r", "c2", "run_cmd", { command: "bun test" }, { exitCode: 0, output: "ok" });
      expect(typeof applyFailedAttempts(db, "r", { expandTool: true })).toBe("number");
      const rows = liveRows(db, "r");
      expect(rows.map((r) => r.item.kind)).toEqual(["user_text", "note", "assistant", "tool_result"]);
      expect(rows.filter((r) => r.item.kind === "assistant")).toHaveLength(1);
      expect(rows.some((r) => r.item.kind === "tool_result" && r.item.toolCallId === "c1")).toBe(false);
    } finally {
      db.close();
    }
    const mixed = openLog(":memory:");
    try {
      startRun(mixed, "r");
      userSays(mixed, "r", "fix");
      appendTranscript(mixed, "r", [
        { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [
          { id: "c1", idGenerated: false, name: "run_cmd", args: { command: "bun test" } },
          { id: "c2", idGenerated: false, name: "run_cmd", args: { command: "bun run lint" } },
        ] } },
      ]);
      const p1 = appendEvent(mixed, "r", "tool.proposed", { tool: "run_cmd", args: { command: "bun test" } }, { actor: "model" });
      const s1 = appendEvent(mixed, "r", "tool.result", { tool: "run_cmd", proposalId: p1.id, ok: true, output: { exitCode: 1, output: FAILING_CMD } }, { actor: "tool" }).seq;
      appendTranscript(mixed, "r", [{ source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: FAILING_CMD } }]);
      const p2 = appendEvent(mixed, "r", "tool.proposed", { tool: "run_cmd", args: { command: "bun run lint" } }, { actor: "model" });
      appendEvent(mixed, "r", "tool.result", { tool: "run_cmd", proposalId: p2.id, ok: true, output: { exitCode: 0, output: "lint ok" } }, { actor: "tool" });
      appendTranscript(mixed, "r", [{ source: "tool", item: { kind: "tool_result", toolCallId: "c2", ok: true, content: "lint ok" } }]);
      const s3 = call(mixed, "r", "c3", "run_cmd", { command: "bun test" }, { exitCode: 0, output: "ok" });
      expect(typeof applyFailedAttempts(mixed, "r", { expandTool: true })).toBe("number");
      const rows = liveRows(mixed, "r");
      expect(rows.map((r) => r.item.kind)).toEqual(["user_text", "assistant", "tool_result", "tool_result", "assistant", "tool_result"]);
      const stub = rows[2]!.item;
      expect(stub.kind === "tool_result" && stub.toolCallId).toBe("c1");
      expect(stub.kind === "tool_result" && stub.ok).toBe(true);
      expect(stub.kind === "tool_result" && stub.content.startsWith(CLEAN_MARK)).toBe(true);
      expect(stub.kind === "tool_result" && stub.content).toContain(`history_expand(${s1}) shows it.]`);
      expect(stub.kind === "tool_result" && stub.content).toContain(`fixed at #${s3}.`);
      const kept = rows[3]!.item;
      expect(kept).toEqual({ kind: "tool_result", toolCallId: "c2", ok: true, content: "lint ok" });
    } finally {
      mixed.close();
    }
  });

  test("newest group untouched, second apply no-op, notes stable and recoverable", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      userSays(db, "r", "fix");
      appendTranscript(db, "r", [
        { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [
          { id: "c1", idGenerated: false, name: "run_cmd", args: { command: "bun test" } },
          { id: "c2", idGenerated: false, name: "run_cmd", args: { command: "bun test" } },
        ] } },
      ]);
      const p1 = appendEvent(db, "r", "tool.proposed", { tool: "run_cmd", args: { command: "bun test" } }, { actor: "model" });
      appendEvent(db, "r", "tool.result", { tool: "run_cmd", proposalId: p1.id, ok: true, output: { exitCode: 1, output: FAILING_CMD } }, { actor: "tool" });
      appendTranscript(db, "r", [{ source: "tool", item: { kind: "tool_result", toolCallId: "c1", ok: true, content: FAILING_CMD } }]);
      const p2 = appendEvent(db, "r", "tool.proposed", { tool: "run_cmd", args: { command: "bun test" } }, { actor: "model" });
      appendEvent(db, "r", "tool.result", { tool: "run_cmd", proposalId: p2.id, ok: true, output: { exitCode: 0, output: "ok" } }, { actor: "tool" });
      appendTranscript(db, "r", [{ source: "tool", item: { kind: "tool_result", toolCallId: "c2", ok: true, content: "ok" } }]);
      expect(applyFailedAttempts(db, "r", { expandTool: true })).toBeUndefined();
      expect(readRun(db, "r").filter((e) => e.kind === "transcript.rewrite")).toHaveLength(0);
    } finally {
      db.close();
    }
    const build = (): { db: Db; s1: number; s2: number } => {
      const d = openLog(":memory:");
      startRun(d, "r");
      userSays(d, "r", "fix");
      const s1 = failCmd(d, "r", "c1", "bun test", FAILING_CMD, { ok: true, output: { exitCode: 1, output: FAILING_CMD } }, true);
      const s2 = call(d, "r", "c2", "run_cmd", { command: "bun test" }, { exitCode: 0, output: "ok" });
      return { db: d, s1, s2 };
    };
    const first = build();
    const second = build();
    try {
      expect(typeof applyFailedAttempts(first.db, "r", { expandTool: true })).toBe("number");
      const noteText = (liveRows(first.db, "r").find((r) => r.item.kind === "note")!.item as { kind: "note"; text: string }).text;
      const again = applyFailedAttempts(first.db, "r", { expandTool: true });
      expect(again).toBeUndefined();
      const rewrites = readRun(first.db, "r").filter((e) => e.kind === "transcript.rewrite");
      expect(rewrites).toHaveLength(1);
      expect(JSON.parse(rewrites[0]!.payload) as { kind: string }).toMatchObject({ kind: "failed_attempt" });
      expect(typeof applyFailedAttempts(second.db, "r", { expandTool: true })).toBe("number");
      const noteText2 = (liveRows(second.db, "r").find((r) => r.item.kind === "note")!.item as { kind: "note"; text: string }).text;
      expect(noteText2).toBe(noteText);
      expect(noteText).toContain(String(first.s1));
      expect(noteText).toContain(`#${first.s2}`);
      expect(first.s1).toBe(second.s1);
      expect(first.s2).toBe(second.s2);
      const original = readRun(first.db, "r").find((e) => e.seq === first.s1);
      expect(original?.kind).toBe("tool.result");
      expect(original!.payload).toContain("bun test");
    } finally {
      first.db.close();
      second.db.close();
    }
  });
});

describe("failed attempts compaction", () => {
  function setup(): { db: Db } {
    const db = openLog(":memory:");
    startRun(db, "r");
    userSays(db, "r", "fix the importer");
    failCmd(db, "r", "c1", "bun test", FAILING_CMD, { ok: true, output: { exitCode: 1, output: FAILING_CMD } }, true);
    call(db, "r", "c2", "run_cmd", { command: "bun test" }, { exitCode: 0, output: `ok ${"row,".repeat(2000)}` });
    return { db };
  }

  test("absent dep leaves steps unchanged", async () => {
    const { db } = setup();
    try {
      const before = measureLive(db, "r", "");
      const out = await compact(db, "r", {
        prefixBytes: "",
        target: 1,
        mask: { keepTurns: 10, minChars: 100_000 },
        summarize: async () => "s",
      });
      expect(out.steps.some((s) => s.strategy === "clean_failures")).toBe(false);
      expect(before).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test("clean failures under target skips mask and summarize", async () => {
    const { db } = setup();
    try {
      const before = measureLive(db, "r", "");
      const summarized: string[] = [];
      const probe = openLog(":memory:");
      try {
        startRun(probe, "r");
        userSays(probe, "r", "fix the importer");
        failCmd(probe, "r", "c1", "bun test", FAILING_CMD, { ok: true, output: { exitCode: 1, output: FAILING_CMD } }, true);
        call(probe, "r", "c2", "run_cmd", { command: "bun test" }, { exitCode: 0, output: `ok ${"row,".repeat(2000)}` });
        applyFailedAttempts(probe, "r", { expandTool: false });
        const afterClean = measureLive(probe, "r", "");
        const target = afterClean;
        expect(target).toBeLessThan(before);
        const out = await compact(db, "r", {
          prefixBytes: "",
          target,
          mask: {
            keepTurns: 10,
            minChars: 100_000,
          },
          summarize: async () => {
            summarized.push("called");
            return "s";
          },
          cleanFailures: () => applyFailedAttempts(db, "r", { expandTool: false }),
        });
        expect(out.steps.map((s) => s.strategy)).toEqual(["clean_failures"]);
        expect(summarized).toEqual([]);
      } finally {
        probe.close();
      }
    } finally {
      db.close();
    }
  });
});

describe("failed attempts config", () => {
  test("effective flag appears only when true", () => {
    expect(effectiveCodeGraph({ cleanFailures: true }, undefined)).toMatchObject({ cleanFailures: true });
    expect("cleanFailures" in effectiveCodeGraph(undefined, undefined)).toBe(false);
    expect("cleanFailures" in effectiveCodeGraph({ cleanFailures: false }, undefined)).toBe(false);
    expect("cleanFailures" in effectiveCodeGraph({}, undefined)).toBe(false);
  });

  test("parse accepts boolean and rejects the rest", () => {
    expect(parseCodeGraph("p", { cleanFailures: true }, [])).toEqual({ cleanFailures: true });
    expect(() => parseCodeGraph("p", { cleanFailures: "yes" }, [])).toThrow();
    expect(() => parseCodeGraph("p", { cleanFailures: 1 }, [])).toThrow();
  });
});
