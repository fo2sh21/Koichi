import { expect, test } from "bun:test";
import { liveRows } from "../src/context/mask.ts";
import { applyStashes } from "../src/context/recall/stash.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { contextExpandTool, contextFoldTool } from "../src/tools/context.ts";

function callTool(db: ReturnType<typeof openLog>, runId: string, id: string, tool: string, args: Record<string, unknown>, output: unknown): number {
  appendTranscript(db, runId, [
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: tool, args }] } },
  ]);
  const prop = appendEvent(db, runId, "tool.proposed", { tool, args }, { actor: "model" });
  const seq = appendEvent(db, runId, "tool.result", { tool, proposalId: prop.id, ok: true, output }, { actor: "kernel" }).seq;
  appendTranscript(db, runId, [
    { source: "tool", item: { kind: "tool_result", toolCallId: id, ok: true, content: JSON.stringify(output) } },
  ]);
  return seq;
}

test("context_fold by seq yields a stub handle that expands the folded result", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "task" } }]);
    const resultSeq = callTool(db, "r", "c1", "read_file", { path: "a.ts" }, { content: "IMPORTANT_FILE_BODY" });
    const ctx = { projectRoot: ".", runId: "r", log: db };

    const foldOut = contextFoldTool.run({ seqFrom: resultSeq, seqTo: resultSeq, label: "first read" }, ctx) as {
      queued: boolean;
      handle: string;
    };
    expect(foldOut.queued).toBe(true);
    callTool(db, "r", "c2", "context_fold", { seqFrom: resultSeq, seqTo: resultSeq, label: "first read" }, foldOut);

    const res = applyStashes(db, "r");
    expect(res.folded).toBe(1);

    const stub = liveRows(db, "r").find((r) => r.item.kind === "note")?.item;
    expect(stub?.kind === "note" && stub.text.includes(`context_expand("${foldOut.handle}")`)).toBe(true);

    const expanded = contextExpandTool.run({ handle: foldOut.handle }, ctx) as { found: boolean; content?: string };
    expect(expanded.found).toBe(true);
    expect(expanded.content).toContain("IMPORTANT_FILE_BODY");
  } finally {
    db.close();
  }
});
