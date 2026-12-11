import { describe, expect, test } from "bun:test";
import { compact, measureLive } from "../src/context/compaction.ts";
import { liveRows, type LiveRow } from "../src/context/mask.ts";
import { applyStaleReads, normalizeStalePath, planStaleReads, type StaleResultInfo } from "../src/context/trim/stale-reads.ts";
import { STASH_MARK } from "../src/context/recall/handles.ts";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import { call, userSays } from "./recall-helpers.ts";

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

describe("stale reads planner", () => {
  test("read then full reread stubs the first", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(2, 0, "c1", big("first")),
      assistantRow(3, 0, [{ id: "c2", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(4, 0, "c2", big("second")),
    ];
    const all: StaleResultInfo[] = [
      { seq: 10, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
      { seq: 20, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
    ];
    const out = planStaleReads(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true });
    expect(out).toHaveLength(1);
    expect(out[0]!.index).toBe(1);
    expect(out[0]!.oldSeq).toBe(10);
    expect(out[0]!.newSeq).toBe(20);
    expect(out[0]!.kind).toBe("read");
    expect(out[0]!.stub).toBe("[Stale read of a.txt (event #10), superseded by the read at #20. history_expand(10) shows it.]");
  });

  test("read then edit stubs with edit", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(2, 0, "c1", big("first")),
      assistantRow(3, 0, [{ id: "c2", name: "edit_file", args: { path: "a.txt" } }]),
      resultRow(4, 0, "c2", big("edited")),
    ];
    const all: StaleResultInfo[] = [
      { seq: 10, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
      { seq: 20, tool: "edit_file", path: "a.txt", ok: true, fullRead: false, edit: true },
    ];
    const out = planStaleReads(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: false });
    expect(out).toHaveLength(1);
    expect(out[0]!.kind).toBe("edit");
    expect(out[0]!.stub).toBe("[Stale read of a.txt (event #10), superseded by the edit at #20. Read the file again if you need it.]");
  });

  test("outline, unchanged and partial rereads never supersede", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(2, 0, "c1", big("first")),
      assistantRow(3, 0, [{ id: "c2", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(4, 0, "c2", big("second")),
    ];
    for (const late of [
      { seq: 20, tool: "read_file", path: "a.txt", ok: true, fullRead: false, edit: false },
    ]) {
      const all: StaleResultInfo[] = [
        { seq: 10, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
        late,
      ];
      expect(planStaleReads(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true })).toEqual([]);
    }
  });

  test("failed edit never supersedes", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(2, 0, "c1", big("first")),
      assistantRow(3, 0, [{ id: "c2", name: "edit_file", args: { path: "a.txt" } }]),
      resultRow(4, 0, "c2", "nope", false),
    ];
    const all: StaleResultInfo[] = [
      { seq: 10, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
      { seq: 20, tool: "edit_file", path: "a.txt", ok: false, fullRead: false, edit: false },
    ];
    expect(planStaleReads(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true })).toEqual([]);
  });

  test("different paths never stub", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(2, 0, "c1", big("first")),
      assistantRow(3, 0, [{ id: "c2", name: "read_file", args: { path: "b.txt" } }]),
      resultRow(4, 0, "c2", big("second")),
    ];
    const all: StaleResultInfo[] = [
      { seq: 10, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
      { seq: 20, tool: "read_file", path: "b.txt", ok: true, fullRead: true, edit: false },
    ];
    expect(planStaleReads(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true })).toEqual([]);
  });

  test("newest group is never stubbed", () => {
    const rows: LiveRow[] = [
      assistantRow(1, 0, [
        { id: "c1", name: "read_file", args: { path: "a.txt" } },
        { id: "c2", name: "read_file", args: { path: "a.txt" } },
      ]),
      resultRow(2, 0, "c1", big("first")),
      resultRow(2, 1, "c2", big("second")),
    ];
    const all: StaleResultInfo[] = [
      { seq: 10, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
      { seq: 20, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
    ];
    expect(planStaleReads(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true })).toEqual([]);
  });

  test("normalisation and skip rules", () => {
    expect(normalizeStalePath(".\\a.txt")).toBe("a.txt");
    expect(normalizeStalePath("./a.txt")).toBe("a.txt");
    const rows: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(2, 0, "c1", "tiny"),
      assistantRow(3, 0, [{ id: "c2", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(4, 0, "c2", big("second")),
    ];
    const all: StaleResultInfo[] = [
      { seq: 10, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
      { seq: 20, tool: "read_file", path: "a.txt", ok: true, fullRead: true, edit: false },
    ];
    expect(planStaleReads(rows, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true })).toEqual([]);
    const masked: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "read_file", args: { path: "a.txt" } }]),
      { ...resultRow(2, 0, "c1", big("first")), item: { kind: "tool_result", toolCallId: "c1", ok: true, content: big("first"), masked: { tool: "read_file", args: {}, chars: 10, blobRef: "x" } } },
      assistantRow(3, 0, [{ id: "c2", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(4, 0, "c2", big("second")),
    ];
    expect(planStaleReads(masked, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true })).toEqual([]);
    const stashed: LiveRow[] = [
      assistantRow(1, 0, [{ id: "c1", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(2, 0, "c1", `${STASH_MARK}o10]`),
      assistantRow(3, 0, [{ id: "c2", name: "read_file", args: { path: "a.txt" } }]),
      resultRow(4, 0, "c2", big("second")),
    ];
    expect(planStaleReads(stashed, all, byCallOf([["c1", 10], ["c2", 20]]), { expandTool: true })).toEqual([]);
  });
});

describe("stale reads apply", () => {
  function setupTwoReads(): { db: ReturnType<typeof openLog>; s1: number; s2: number } {
    const db = openLog(":memory:");
    startRun(db, "r");
    userSays(db, "r", "fix");
    const s1 = call(db, "r", "c1", "read_file", { path: "a.txt" }, { path: "a.txt", content: "A".repeat(3000) });
    const s2 = call(db, "r", "c2", "read_file", { path: "a.txt" }, { path: "a.txt", content: "B".repeat(3000) });
    return { db, s1, s2 };
  }

  test("rewrite is singular, stable and idempotent", () => {
    const { db, s1, s2 } = setupTwoReads();
    try {
      const seq = applyStaleReads(db, "r", { expandTool: true });
      expect(typeof seq).toBe("number");
      const rewrites = readRun(db, "r").filter((e) => e.kind === "transcript.rewrite");
      expect(rewrites).toHaveLength(1);
      const payload = JSON.parse(rewrites[0]!.payload) as { kind: string };
      expect(payload.kind).toBe("stale_read");
      const rows = liveRows(db, "r");
      const stub = rows.find((r) => r.item.kind === "tool_result" && r.item.content.startsWith("[Stale read of"))!;
      expect(stub).toBeDefined();
      expect(stub.item.kind === "tool_result" && stub.item.content).toContain(`(event #${s1})`);
      expect(stub.item.kind === "tool_result" && stub.item.content).toContain(`at #${s2}`);
      expect(stub.item.kind === "tool_result" && stub.item.content).toContain(`history_expand(${s1}) shows it.]`);
      const firstText = stub.item.kind === "tool_result" ? stub.item.content : "";
      const again = applyStaleReads(db, "r", { expandTool: true });
      expect(again).toBeUndefined();
      expect(readRun(db, "r").filter((e) => e.kind === "transcript.rewrite")).toHaveLength(1);
      const second = setupTwoReads();
      try {
        second.db && applyStaleReads(second.db, "r", { expandTool: true });
        const rows2 = liveRows(second.db, "r");
        const stub2 = rows2.find((r) => r.item.kind === "tool_result" && r.item.content.startsWith("[Stale read of"))!;
        expect(stub2.item.kind === "tool_result" && stub2.item.content).toBe(firstText);
      } finally {
        second.db.close();
      }
    } finally {
      db.close();
    }
  });

  test("real read_file shapes decide supersession", () => {
    const full = { path: "a.txt", content: "A".repeat(3000) };
    const laterCases: { name: string; output: unknown; tool?: string; args?: Record<string, unknown> }[] = [
      { name: "outline", output: { path: "a.txt", outline: true, content: "B".repeat(3000) } },
      { name: "unchanged", output: { path: "a.txt", unchanged: true, lines: "1-50 of 50", note: "already seen" } },
      { name: "partial", output: { path: "a.txt", lines: "5-10 of 100", content: "B".repeat(3000) } },
      { name: "truncated", output: { path: "a.txt", truncated: true, content: "B".repeat(3000) } },
    ];
    for (const c of laterCases) {
      const db = openLog(":memory:");
      try {
        startRun(db, "r");
        userSays(db, "r", "fix");
        call(db, "r", "c1", "read_file", { path: "a.txt" }, full);
        call(db, "r", "c2", "read_file", c.args ?? { path: "a.txt" }, c.output);
        expect(applyStaleReads(db, "r", { expandTool: true })).toBeUndefined();
        expect(readRun(db, "r").filter((e) => e.kind === "transcript.rewrite")).toHaveLength(0);
      } finally {
        db.close();
      }
    }
    const failedDb = openLog(":memory:");
    try {
      startRun(failedDb, "r");
      userSays(failedDb, "r", "fix");
      call(failedDb, "r", "c1", "read_file", { path: "a.txt" }, full);
      appendTranscript(failedDb, "r", [
        { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id: "c2", idGenerated: false, name: "edit_file", args: { path: "a.txt" } }] } },
      ]);
      const prop = appendEvent(failedDb, "r", "tool.proposed", { tool: "edit_file", args: { path: "a.txt" } }, { actor: "model" });
      appendEvent(failedDb, "r", "tool.result", { tool: "edit_file", proposalId: prop.id, ok: false, error: "old text not found" }, { actor: "tool" });
      appendTranscript(failedDb, "r", [{ source: "tool", item: { kind: "tool_result", toolCallId: "c2", ok: false, content: "old text not found" } }]);
      expect(applyStaleReads(failedDb, "r", { expandTool: true })).toBeUndefined();
      expect(readRun(failedDb, "r").filter((e) => e.kind === "transcript.rewrite")).toHaveLength(0);
    } finally {
      failedDb.close();
    }
    const wholeRangeDb = openLog(":memory:");
    try {
      startRun(wholeRangeDb, "r");
      userSays(wholeRangeDb, "r", "fix");
      const s1 = call(wholeRangeDb, "r", "c1", "read_file", { path: "a.txt" }, full);
      const s2 = call(wholeRangeDb, "r", "c2", "read_file", { path: "a.txt" }, { path: "a.txt", lines: "1-100 of 100", content: "B".repeat(3000) });
      const seq = applyStaleReads(wholeRangeDb, "r", { expandTool: true });
      expect(typeof seq).toBe("number");
      const stub = liveRows(wholeRangeDb, "r").find((r) => r.item.kind === "tool_result" && r.item.content.startsWith("[Stale read of"))!;
      expect(stub.item.kind === "tool_result" && stub.item.content).toContain(`(event #${s1})`);
      expect(stub.item.kind === "tool_result" && stub.item.content).toContain(`at #${s2}`);
    } finally {
      wholeRangeDb.close();
    }
    const editDb = openLog(":memory:");
    try {
      startRun(editDb, "r");
      userSays(editDb, "r", "fix");
      call(editDb, "r", "c1", "read_file", { path: "a.txt" }, full);
      call(editDb, "r", "c2", "edit_file", { path: "a.txt" }, { path: "a.txt" });
      const seq = applyStaleReads(editDb, "r", { expandTool: true });
      expect(typeof seq).toBe("number");
      const stub = liveRows(editDb, "r").find((r) => r.item.kind === "tool_result" && r.item.content.startsWith("[Stale read of"))!;
      expect(stub.item.kind === "tool_result" && stub.item.content).toContain("superseded by the edit at");
    } finally {
      editDb.close();
    }
    const slashDb = openLog(":memory:");
    try {
      startRun(slashDb, "r");
      userSays(slashDb, "r", "fix");
      const s1 = call(slashDb, "r", "c1", "read_file", { path: "a.txt" }, full);
      const s2 = call(slashDb, "r", "c2", "read_file", { path: "./a.txt" }, { path: "./a.txt", content: "B".repeat(3000) });
      const seq = applyStaleReads(slashDb, "r", { expandTool: true });
      expect(typeof seq).toBe("number");
      const stub = liveRows(slashDb, "r").find((r) => r.item.kind === "tool_result" && r.item.content.startsWith("[Stale read of"))!;
      expect(stub.item.kind === "tool_result" && stub.item.content).toContain(`(event #${s1})`);
      expect(stub.item.kind === "tool_result" && stub.item.content).toContain(`at #${s2}`);
    } finally {
      slashDb.close();
    }
  });
});

describe("stale reads compaction", () => {
  function setup(): { db: ReturnType<typeof openLog> } {
    const db = openLog(":memory:");
    startRun(db, "r");
    userSays(db, "r", "fix the importer");
    call(db, "r", "c1", "read_file", { path: "a.txt" }, { path: "a.txt", content: `BIG ${"row,".repeat(2000)}` });
    call(db, "r", "c2", "read_file", { path: "a.txt" }, { path: "a.txt", content: `BIG2 ${"row,".repeat(2000)}` });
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
      expect(out.steps.some((s) => s.strategy === "stale_reads")).toBe(false);
      expect(before).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  test("stale reads under target skips mask and summarize", async () => {
    const { db } = setup();
    try {
      const before = measureLive(db, "r", "");
      const summarized: string[] = [];
      const probe = openLog(":memory:");
      try {
        startRun(probe, "r");
        userSays(probe, "r", "fix the importer");
        call(probe, "r", "c1", "read_file", { path: "a.txt" }, { path: "a.txt", content: `BIG ${"row,".repeat(2000)}` });
        call(probe, "r", "c2", "read_file", { path: "a.txt" }, { path: "a.txt", content: `BIG2 ${"row,".repeat(2000)}` });
        applyStaleReads(probe, "r", { expandTool: false });
        const afterStale = measureLive(probe, "r", "");
        const target = afterStale;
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
          staleReads: () => applyStaleReads(db, "r", { expandTool: false }),
        });
        expect(out.steps.map((s) => s.strategy)).toEqual(["stale_reads"]);
        expect(summarized).toEqual([]);
      } finally {
        probe.close();
      }
    } finally {
      db.close();
    }
  });
});

describe("stale reads config", () => {
  test("effective flag appears only when true", () => {
    expect(effectiveCodeGraph({ staleReads: true }, undefined)).toMatchObject({ staleReads: true });
    expect("staleReads" in effectiveCodeGraph(undefined, undefined)).toBe(false);
    expect("staleReads" in effectiveCodeGraph({ staleReads: false }, undefined)).toBe(false);
    expect("staleReads" in effectiveCodeGraph({}, undefined)).toBe(false);
  });

  test("parse accepts boolean and rejects the rest", () => {
    expect(parseCodeGraph("p", { staleReads: true }, [])).toEqual({ staleReads: true });
    expect(() => parseCodeGraph("p", { staleReads: "yes" }, [])).toThrow();
    expect(() => parseCodeGraph("p", { staleReads: 1 }, [])).toThrow();
  });
});
