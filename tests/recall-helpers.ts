import { appendEvent, type openLog } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";

export type Db = ReturnType<typeof openLog>;

export function userSays(db: Db, runId: string, text: string): void {
  appendTranscript(db, runId, [{ source: "user", item: { kind: "user_text", text } }]);
}

export function call(db: Db, runId: string, id: string, tool: string, args: Record<string, unknown>, output: unknown, content?: string): number {
  appendTranscript(db, runId, [
    { source: "model", item: { kind: "assistant", text: "", reasoning: [], toolCalls: [{ id, idGenerated: false, name: tool, args }] } },
  ]);
  const prop = appendEvent(db, runId, "tool.proposed", { tool, args }, { actor: "model" });
  const seq = appendEvent(db, runId, "tool.result", { tool, proposalId: prop.id, ok: true, output }, { actor: "kernel" }).seq;
  const text = content ?? (typeof output === "string" ? output : JSON.stringify(output));
  appendTranscript(db, runId, [{ source: "tool", item: { kind: "tool_result", toolCallId: id, ok: true, content: text } }]);
  return seq;
}
