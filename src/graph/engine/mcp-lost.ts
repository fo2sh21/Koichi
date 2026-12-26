import { appendEvent, withEventTransaction, type LogEvent } from "../../core/event-log.ts";
import type { TranscriptItem } from "../../core/transcript.ts";
import type { ToolDef } from "../../tools/contracts.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { pushObservation } from "./observations.ts";
import { appendToolResult, noteAppended } from "./provider-turn.ts";
import type { RunContext } from "./run-context.ts";

export function mcpLostCallMessage(toolName: string, detail?: string): string {
  const base = `The server call ${toolName} stopped before an answer came back${detail ? ` (${detail})` : ""}. This may have happened; check before doing it again.`;
  return base;
}

export function recordMcpLostCall(input: {
  rc: RunContext;
  def: ToolDef;
  toolName: string;
  effectClass: string;
  approvedEventId: number;
  proposalEventId: number;
  toolCallId: string | undefined;
  detail?: string;
}): { event: LogEvent; message: string } {
  const { rc, def, toolName, effectClass, approvedEventId, proposalEventId, toolCallId, detail } = input;
  const message = mcpLostCallMessage(toolName, detail);
  let items: TranscriptItem[] = [];
  const event = withLogWriteRetry("unconfirmed_effect.mcp_lost", () =>
    withEventTransaction(rc.db, () => {
      const ev = appendEvent(
        rc.db,
        rc.runId,
        "unconfirmed_effect",
        {
          approvedEventId,
          proposalId: proposalEventId,
          tool: toolName,
          effectClass,
          reason: "mcp_connection_lost",
          ...(rc.currentCaller?.kind === "script" ? { caller: rc.currentCaller } : {}),
        },
        { parentId: approvedEventId, actor: "kernel" },
      );
      items = toolCallId ? appendToolResult(rc, toolCallId, false, message, "harness", def.fold) : [];
      return ev;
    }),
  );
  noteAppended(rc, items);
  pushObservation(rc.observations, { tool: toolName, ok: false, error: message });
  return { event, message };
}

export function noteMcpLostResult(
  rc: RunContext,
  def: ToolDef,
  toolName: string,
  toolCallId: string | undefined,
  detail: string,
): string {
  const message = mcpLostCallMessage(toolName, detail);
  if (toolCallId) {
    try {
      const items = withLogWriteRetry("tool_result.mcp_lost", () =>
        appendToolResult(rc, toolCallId, false, message, "harness", def.fold),
      );
      noteAppended(rc, items);
    } catch {}
  }
  if (!rc.pendingNotes.some((n) => n.item.kind === "note" && n.item.text === message)) {
    rc.pendingNotes.push({ source: "harness", item: { kind: "note", text: message } });
  }
  return message;
}
