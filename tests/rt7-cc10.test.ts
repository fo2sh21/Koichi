import { expect, test } from "bun:test";
import { applyStashes } from "../src/context/recall/stash.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { contextFoldTool } from "../src/tools/context.ts";

function callTool(
  db: ReturnType<typeof openLog>,
  runId: string,
  id: string,
  tool: string,
  args: Record<string, unknown>,
  output: unknown,
): number {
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

test("C-10 (#307): reused provider toolCallId prevents folding the earlier result", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: "task" } }]);
    const first = callTool(db, "r", "dup", "read_file", { path: "a.ts" }, { content: "FIRST" });
    callTool(db, "r", "dup", "read_file", { path: "b.ts" }, { content: "SECOND" });
    callTool(db, "r", "tail", "read_file", { path: "c.ts" }, { content: "TAIL" });
    const ctx = { projectRoot: ".", runId: "r", log: db };
    const foldOut = contextFoldTool.run({ handle: `o${first}`, label: "fold first" }, ctx);
    callTool(db, "r", "f1", "context_fold", { handle: `o${first}`, label: "fold first" }, foldOut);
    expect(applyStashes(db, "r").folded).toBe(1);
  } finally {
    db.close();
  }
});
