import { appendEvent } from "../../core/event-log.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { runTranscript, type KernelTurn } from "./provider-turn.ts";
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

export const LIST_CHECK_NUDGE_EVENT = "turn.list_check_nudge";
export const MAX_LIST_CHECK_NUDGES = 1;

const EXHAUSTIVE = [/\bevery\b/, /\ball of the\b/, /\blist all\b/, /\beach of the\b/, /\bfull list\b/, /\bcomplete list\b/];
const LIST_ITEM = /^\s*(?:[-*]|\d+\.)\s*\S/gm;

export const LIST_CHECK_NOTE =
  "Before you finish: your answer lists items the task asked for in full. Check the list against the code with one search (run_script or search_corpus) and add anything missing. Then end with your complete final answer again, not a pointer to an earlier message.";

function exceeded(rc: RunContext): boolean {
  const row = rc.db
    .query("SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND kind = ?")
    .get(rc.runId, LIST_CHECK_NUDGE_EVENT) as { n: number };
  return row.n >= MAX_LIST_CHECK_NUDGES;
}

function asksForList(rc: RunContext, prompt: string | undefined): boolean {
  const texts = runTranscript(rc)
    .filter((i): i is Extract<typeof i, { kind: "user_text" }> => i.kind === "user_text")
    .map((i) => i.text);
  if (prompt !== undefined) texts.push(prompt);
  const lower = texts.join("\n").toLowerCase();
  return EXHAUSTIVE.some((re) => re.test(lower));
}

function listsAtLeastThree(answer: string): boolean {
  return (answer.match(LIST_ITEM) ?? []).length >= 3;
}

export interface ListCheckNudge {
  turn: KernelTurn;
  apply: () => void;
}

export function nudgeListCheck(rc: RunContext, nodeId: string, turn: KernelTurn, prompt?: string): ListCheckNudge {
  const none = { turn, apply: () => {} };
  if (rc.opts.codeGraph?.listCheck !== true) return none;
  if (turn.stopReason !== "completed" || turn.proposals.length > 0 || turn.brokenCalls.length > 0 || turn.emitSubgraph) return none;
  if (!asksForList(rc, prompt)) return none;
  const answer = turn.finalAnswer ?? turn.text;
  if (!listsAtLeastThree(answer)) return none;
  if (exceeded(rc)) return none;
  const { finalAnswer: _finalAnswer, ...rest } = turn;
  return {
    turn: { ...rest, stopReason: "continue" },
    apply: () => {
      rc.pendingNotes.push({ source: "harness", item: { kind: "note", text: LIST_CHECK_NOTE } });
      withLogWriteRetry(LIST_CHECK_NUDGE_EVENT, () =>
        appendEvent(rc.db, rc.runId, LIST_CHECK_NUDGE_EVENT, { nodeId, nudge: 1 }, { actor: "kernel" }),
      );
    },
  };
}
