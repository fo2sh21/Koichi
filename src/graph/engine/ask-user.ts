import { appendEvent, withEventTransaction } from "../../core/event-log.ts";
import { ingestTranscriptItems, type TranscriptEntry } from "../../core/transcript.ts";
import type { ModelToolProposal } from "../nodes.ts";
import type { Reversibility } from "../../tools/contracts.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { pushObservation } from "./observations.ts";
import { saveCursorAndPause } from "./outcomes.ts";
import { noteAppended } from "./provider-turn.ts";
import { rcRegistry, type RunContext } from "./run-context.ts";
import { recordUserRules } from "./ledger-hooks.ts";
import type { CursorFrame, GraphRunOutcome, PendingProposalState } from "./types.ts";

export const ASK_USER_TOOL = "ask_user";
export const ASK_USER_NOT_RUN_CONTENT =
  "not run: the turn paused to ask the user; call it again if still needed";
export const ASK_USER_ANSWER_CONTENT = "The user answered; their reply follows.";
export const USER_DENIAL_CONTENT = "denied by the user; the tool did not run. Their instructions follow.";

export function appendUserDenial(rc: RunContext, toolCallId: string, note: string): void {
  const content =
    rc.program !== undefined
      ? `denied by ${rc.program}, acting for the user; the tool did not run. Their instructions follow.`
      : USER_DENIAL_CONTENT;
  const entries: TranscriptEntry[] = [
    { source: "harness", item: { kind: "tool_result", toolCallId, ok: false, content } },
    { source: "user", item: { kind: "user_text", text: note } },
  ];
  withEventTransaction(rc.db, () => {
    const parts = rc.program !== undefined ? [{ text: note, origin: "human" as const, program: rc.program }] : undefined;
    const stored = ingestTranscriptItems(rc.db, entries, parts);
    appendEvent(rc.db, rc.runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
    noteAppended(rc, stored.items);
  });
}

interface AskPauseRequest {
  nodeId: string;
  toolName: string;
  args: unknown;
  proposalEventId: number;
  remainingProposals?: ModelToolProposal[];
  frames: CursorFrame[];
  nextCursorNodeId?: string | null;
  stopReasonAfterPending?: "completed" | "abstain" | "continue";
  nodeReversibility?: Reversibility;
  toolCallId?: string;
}

export function maybeRecordAskUserAnswer(
  rc: RunContext,
  toolName: string,
  existingProposalEventId: number | undefined,
  toolCallId: string | undefined,
): { result: ToolDispatchResult } | undefined {
  if (toolName !== ASK_USER_TOOL) return undefined;
  if (existingProposalEventId === undefined) return undefined;
  const answer = rc.singleUseAskAnswer;
  if (answer === undefined) return undefined;
  rc.singleUseAskAnswer = undefined;
  const entries: TranscriptEntry[] = [];
  if (toolCallId !== undefined) {
    entries.push({
      source: "harness",
      item: { kind: "tool_result", toolCallId, ok: true, content: ASK_USER_ANSWER_CONTENT },
    });
  }
  const text = typeof answer === "string" ? answer : JSON.stringify(answer ?? null);
  entries.push({ source: "user", item: { kind: "user_text", text } });
  withEventTransaction(rc.db, () => {
    const parts = [{ text, origin: rc.answerOrigin, ...(rc.program !== undefined ? { program: rc.program } : {}) }];
    const stored = ingestTranscriptItems(rc.db, entries, parts);
    const event = appendEvent(rc.db, rc.runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
    recordUserRules(rc, event.seq, entries, stored.items, parts);
    noteAppended(rc, stored.items);
  });
  rc.consecutiveFailures = 0;
  pushObservation(rc.observations, { tool: toolName, ok: true });
  rc.stateMap.set("lastToolOutput", answer);
  return { result: { ok: true, output: answer } };
}

export function maybePauseForAskUser(
  rc: RunContext,
  req: AskPauseRequest,
): { result: ToolDispatchResult; earlyReturn: GraphRunOutcome } | undefined {
  if (req.toolName !== ASK_USER_TOOL) return undefined;
  const def = rcRegistry(rc).tools.get(ASK_USER_TOOL);
  if (!def) return undefined;
  if (def.validate(req.args, rc.opts.projectRoot) !== null) return undefined;
  const parsed = req.args as { question: string; options?: string[]; why?: string };
  const skipped = (req.remainingProposals ?? []).filter(
    (r): r is ModelToolProposal & { toolCallId: string } => typeof r.toolCallId === "string",
  );
  if (skipped.length > 0) {
    withEventTransaction(rc.db, () => {
      const stored = ingestTranscriptItems(
        rc.db,
        skipped.map(
          (r): TranscriptEntry => ({
            source: "harness",
            item: { kind: "tool_result", toolCallId: r.toolCallId, ok: false, content: ASK_USER_NOT_RUN_CONTENT },
          }),
        ),
      );
      appendEvent(rc.db, rc.runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
      noteAppended(rc, stored.items);
    });
  }
  const pending: PendingProposalState = {
    proposalEventId: req.proposalEventId,
    nodeId: req.nodeId,
    tool: ASK_USER_TOOL,
    args: req.args,
    deferred: false,
    stopReasonAfterPending: req.stopReasonAfterPending,
    nodeReversibility: req.nodeReversibility,
    ...(req.toolCallId !== undefined ? { toolCallId: req.toolCallId } : {}),
  };
  const next =
    req.nextCursorNodeId !== undefined
      ? req.nextCursorNodeId
      : (rc.desugared.edgesByFrom.get(req.nodeId)?.[0]?.to ?? null);
  const summary: Record<string, unknown> = { nodeId: req.nodeId, tool: ASK_USER_TOOL, question: parsed.question };
  if (parsed.options !== undefined) summary.options = parsed.options;
  if (parsed.why !== undefined) summary.why = parsed.why;
  const early = saveCursorAndPause(rc, "awaiting-ask", summary, next, req.frames, pending, req.proposalEventId);
  return {
    result: { ok: false, paused: true, pauseReason: "awaiting-ask", earlyOutcome: early },
    earlyReturn: early,
  };
}
