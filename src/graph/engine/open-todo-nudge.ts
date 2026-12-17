import { appendEvent } from "../../core/event-log.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { KernelTurn } from "./provider-turn.ts";
import type { RunContext } from "./run-context.ts";

export const OPEN_TODO_NUDGE_EVENT = "turn.open_todos_nudge";
export const MAX_OPEN_TODO_NUDGES = 2;

export function openTodoNote(open: readonly { content: string; status: string }[]): string {
  const list = open.map((t) => `- [${t.status}] ${t.content}`).join("\n");
  return `You stopped, but these todo items are still open:\n${list}\nContinue with them. If one no longer applies or is already done, update the todo list to say so before you finish. Your last message is the one shown as your answer, so end with your complete final answer again, not a pointer to an earlier message.`;
}

function nudgesSoFar(rc: RunContext): number {
  const row = rc.db.query("SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND kind = ?").get(rc.runId, OPEN_TODO_NUDGE_EVENT) as { n: number };
  return row.n;
}

export interface OpenTodoNudge {
  turn: KernelTurn;
  apply: () => void;
}

// The note must be queued after the turn is recorded: recording clears pendingNotes.
export function nudgeOpenTodos(rc: RunContext, nodeId: string, turn: KernelTurn): OpenTodoNudge {
  const none = { turn, apply: () => {} };
  if (turn.stopReason !== "completed" || turn.proposals.length > 0 || turn.brokenCalls.length > 0 || turn.emitSubgraph) return none;
  const open = rc.todo.filter((t) => t.status !== "done");
  if (open.length === 0) return none;
  const nudges = nudgesSoFar(rc);
  if (nudges >= MAX_OPEN_TODO_NUDGES) return none;
  const { finalAnswer: _finalAnswer, ...rest } = turn;
  return {
    turn: { ...rest, stopReason: "continue" },
    apply: () => {
      rc.pendingNotes.push({ source: "harness", item: { kind: "note", text: openTodoNote(open) } });
      withLogWriteRetry(OPEN_TODO_NUDGE_EVENT, () =>
        appendEvent(rc.db, rc.runId, OPEN_TODO_NUDGE_EVENT, { nodeId, open: open.length, nudge: nudges + 1 }, { actor: "kernel" }),
      );
    },
  };
}
