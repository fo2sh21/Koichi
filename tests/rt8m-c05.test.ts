import { describe, expect, test } from "bun:test";
import { chainHistory } from "../src/context/fold/chain.ts";
import { outputRecords } from "../src/context/recall/handles.ts";
import { applyStashes } from "../src/context/recall/stash.ts";
import { renderSpanVerbatim, spanResultTaint } from "../src/context/recall/stash-requests.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript, loadTranscriptItem } from "../src/core/transcript.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { contextFoldTool } from "../src/tools/context.ts";

function callTool(
  db: ReturnType<typeof openLog>,
  runId: string,
  id: string,
  tool: string,
  args: Record<string, unknown>,
  output: unknown,
  source: "tool" | "external" = "tool",
): number {
  appendTranscript(db, runId, [
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: tool, args }] } },
  ]);
  const prop = appendEvent(db, runId, "tool.proposed", { tool, args }, { actor: "model" });
  const seq = appendEvent(db, runId, "tool.result", { tool, proposalId: prop.id, ok: true, output }, { actor: "kernel" }).seq;
  appendTranscript(db, runId, [{ source, item: { kind: "tool_result", toolCallId: id, ok: true, content: JSON.stringify(output) } }]);
  return seq;
}

describe("rt8m C-05/C-07: reused toolCallId and escaped tool args", () => {
  test("applyStashes refolds an earlier read_file result when a later context_expand reuses its toolCallId", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "task" } }]);
      callTool(db, "r", "dup", "read_file", { path: "a.ts" }, { content: "IMPORTANT_FILE_CONTENT" });
      callTool(db, "r", "dup", "context_expand", { handle: "o1" }, { content: "EXPANDED" });
      callTool(db, "r", "tail", "read_file", { path: "c.ts" }, { content: "TAIL" });

      applyStashes(db, "r");
      const live = projectedTranscript(db, "r").filter((r) => r.superseded_by === null);
      const contents = live
        .map((r) => loadTranscriptItem(db, r.blob_ref))
        .filter((i) => i.kind === "tool_result")
        .map((i) => i.content);
      expect(contents[0]).toContain("IMPORTANT_FILE_CONTENT");
    } finally {
      db.close();
    }
  });

  test("spanResultTaint does not leak external taint from a later call sharing the same toolCallId", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "task" } }]);
      const first = callTool(db, "r", "dup", "read_file", { path: "a.ts" }, { content: "LOCAL" }, "tool");
      callTool(db, "r", "dup", "web_fetch", { url: "https://example.com" }, { content: "REMOTE" }, "external");

      const h = chainHistory(db, "r");
      const taint = spanResultTaint(db, h, first, first + 1);
      expect(taint.hasExternalItem).toBe(false);
    } finally {
      db.close();
    }
  });

  test("reused toolCallId with identical output still folds the earlier result", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "task" } }]);
      const first = callTool(db, "r", "dup", "read_file", { path: "a.ts" }, { content: "SAME" });
      callTool(db, "r", "dup", "read_file", { path: "a.ts" }, { content: "SAME" });
      callTool(db, "r", "tail", "read_file", { path: "c.ts" }, { content: "TAIL" });

      const ctx = { projectRoot: ".", runId: "r", log: db };
      const foldOut = contextFoldTool.run({ handle: `o${first}`, label: "fold first" }, ctx);
      callTool(db, "r", "f1", "context_fold", { handle: `o${first}`, label: "fold first" }, foldOut);
      expect(applyStashes(db, "r").folded).toBe(1);
    } finally {
      db.close();
    }
  });

  test("renderSpanVerbatim scrubs ANSI-split secret in JSON tool args", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const tail = ["SYNTH9876543210", "abcdef"].join("");
      const key = ["sk", "proj", tail].join("-");
      const seq = appendTranscript(db, "r", [
        {
          source: "model",
          item: {
            kind: "assistant",
            text: "",
            reasoning: [],
            toolCalls: [{ id: "c1", idGenerated: false, name: "run_cmd", args: { command: `echo sk-\x1b[31mproj-${tail}` } }],
          },
        },
      ]).event.seq;
      const out = renderSpanVerbatim(db, chainHistory(db, "r"), seq, seq);
      expect(out).not.toContain(tail);
      expect(out).not.toContain(key);
    } finally {
      db.close();
    }
  });

  test("normal spans still include their paired assistant and report real external taint", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "task" } }]);
      const seq = callTool(db, "r", "c1", "web_fetch", { url: "https://example.com" }, { content: "REMOTE" }, "external");

      const h = chainHistory(db, "r");
      expect(spanResultTaint(db, h, seq, seq).hasExternalItem).toBe(true);
      const out = renderSpanVerbatim(db, h, seq, seq);
      expect(out).toContain("-> web_fetch");
      expect(out).toContain("REMOTE");
    } finally {
      db.close();
    }
  });

  test("two live results with one toolCallId and the same output are both listed as live", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      callTool(db, "r", "dup", "read_file", { path: "a.ts" }, { content: "SAME" });
      callTool(db, "r", "dup", "read_file", { path: "a.ts" }, { content: "SAME" });
      expect(outputRecords(db, "r", chainHistory(db, "r")).map((o) => o.status)).toEqual(["live", "live"]);
    } finally {
      db.close();
    }
  });
});
