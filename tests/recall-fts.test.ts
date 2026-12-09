import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { historyFindTool } from "../src/tools/history.ts";

function result(db: ReturnType<typeof openLog>, runId: string, tool: string, output: Record<string, unknown>): number {
  return appendEvent(db, runId, "tool.result", { tool, output }, { actor: "kernel" }).seq;
}

type Found = { matches: string[]; outputs?: string[] };

describe("history_find over tool output text", () => {
  test("finds words inside outputs with a snippet, not only paths and commands", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      result(db, "r", "run_cmd", { exitCode: 0, stdout: "all good" });
      const hit = result(db, "r", "run_cmd", { exitCode: 1, stdout: `${"noise ".repeat(400)}\nedit-counts.test.ts:41:7 expected 42 received 41\n${"tail ".repeat(400)}` });
      const ctx = { projectRoot: ".", runId: "r", log: db };
      const found = historyFindTool.run({ text: "received 41" }, ctx) as Found;
      expect(found.matches).toEqual([]);
      expect(found.outputs).toHaveLength(1);
      expect(found.outputs![0]!.startsWith(`#${hit} run_cmd: `)).toBe(true);
      expect(found.outputs![0]).toContain("expected 42 received 41");
      expect(found.outputs![0]!.length).toBeLessThan(300);
      expect((historyFindTool.run({ text: "governor" }, ctx) as Found).outputs).toEqual([]);
      expect((historyFindTool.run({ kind: "cmd" }, ctx) as Found).outputs).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("matches inside identifiers, short tokens, and respects seq range and kind", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const a = result(db, "r", "read_file", { path: "src/a.ts", content: "export function governorCheck() { return 7 }" });
      const b = result(db, "r", "run_cmd", { exitCode: 0, stdout: "governor ok 7" });
      const ctx = { projectRoot: ".", runId: "r", log: db };
      const seqs = (q: Record<string, unknown>) => ((historyFindTool.run(q, ctx) as Found).outputs ?? []).map((l) => Number(l.slice(1, l.indexOf(" "))));
      expect(seqs({ text: "governor" })).toEqual([a, b]);
      expect(seqs({ text: "governor 7" })).toEqual([a, b]);
      expect(seqs({ text: "governor", seqFrom: b })).toEqual([b]);
      expect(seqs({ text: "governor", kind: "read" })).toEqual([a]);
      expect(seqs({ text: "governor", limit: 1 })).toEqual([b]);
    } finally {
      db.close();
    }
  });

  test("a fork never finds output its source run recorded after the cut", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "src");
      result(db, "src", "run_cmd", { stdout: "marker before" });
      const cut = appendEvent(db, "src", "checkpoint.created", { label: "POST" }, { actor: "kernel" }).seq;
      result(db, "src", "run_cmd", { stdout: "marker after" });
      startRun(db, "fork");
      appendEvent(db, "fork", "session.handover", { fromRunId: "src", cut: { seq: cut } }, { actor: "kernel" });
      const out = (historyFindTool.run({ text: "marker" }, { projectRoot: ".", runId: "fork", log: db }) as Found).outputs!;
      expect(out).toHaveLength(1);
      expect(out[0]).toContain("marker before");
      const srcOut = (historyFindTool.run({ text: "marker" }, { projectRoot: ".", runId: "src", log: db }) as Found).outputs!;
      expect(srcOut).toHaveLength(2);
    } finally {
      db.close();
    }
  });
});
