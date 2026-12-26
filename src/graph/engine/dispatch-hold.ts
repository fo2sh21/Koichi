import type { SqlDb as Database } from "../../core/sqlite.ts";
import { appendEvent, scrubSecrets } from "../../core/event-log.ts";
import type { Verdict } from "../../gateway/gateway.ts";
import { argHash } from "../../gateway/grants.ts";
import { callStateDigest } from "../../gateway/review/state-digest.ts";
import type { formatProposalArgsForLog } from "../../tools/write_file.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { heldArgsRecipe } from "../../gateway/held-args.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { pushObservation } from "./observations.ts";
import { appendToolResult, noteAppended } from "./provider-turn.ts";
import type { RunContext } from "./run-context.ts";

/** What the session may look at when it decides whether an ask can wait for the end. */
export interface HoldAsk {
  tool: string;
  argHash: string;
}

const HELD_TEXT =
  "held: this call needs the person's yes, so it was NOT run. They will answer it later, together with anything else held. Carry on with the work that does not depend on it, do not retry it or work around it, and say in your final answer that it is waiting.";
const APPROVED_TEXT = "held: the person already said yes to this exact call. It has not run yet; it runs by itself once this turn ends. Do not retry it.";
const REFUSED_TEXT = "denied: the person already said no to this exact call. Do not retry it or work around it.";

interface Earlier {
  heldId: number;
  answer: "yes" | "no" | null;
}

function earlierHold(db: Database, runId: string, sessionId: string, hash: string): Earlier | null {
  const held = db
    .query(
      "SELECT id FROM events WHERE run_id = ? AND kind = 'action.held' AND json_extract(payload, '$.argHash') = ? AND json_extract(payload, '$.repeatOf') IS NULL ORDER BY seq DESC LIMIT 1",
    )
    .get(runId, hash) as { id: number } | null;
  if (!held) return null;
  const answer = db
    .query("SELECT json_extract(payload, '$.decision') AS decision FROM events WHERE run_id = ? AND kind = 'held.answered' AND json_extract(payload, '$.heldId') = ? ORDER BY seq DESC LIMIT 1")
    .get(sessionId, held.id) as { decision: unknown } | null;
  return { heldId: held.id, answer: answer?.decision === "yes" ? "yes" : answer?.decision === "no" ? "no" : null };
}

/** Parks an ask for the person and lets the run go on. Null means the run has to pause for it. */
export function holdCall(input: {
  rc: RunContext;
  verdict: Verdict;
  nodeId: string;
  toolName: string;
  frozenArgs: unknown;
  formatted: ReturnType<typeof formatProposalArgsForLog>;
  resumed: boolean;
  proposalEventId: number | undefined;
  toolCallId: string | undefined;
  mcpDefHash?: string;
}): { result: ToolDispatchResult } | null {
  const { rc, verdict, nodeId, toolName, frozenArgs, formatted, proposalEventId, toolCallId } = input;
  const { db, opts, runId } = rc;
  const caller = rc.currentCaller?.kind === "script" ? rc.currentCaller : undefined;
  if (!opts.holdAsks || verdict.verdict !== "ask" || proposalEventId === undefined || input.resumed) return null;
  const replay = opts.heldReplay !== undefined;
  if (toolCallId === undefined && caller === undefined && !replay) return null;
  const recipe = heldArgsRecipe(formatted, frozenArgs);
  if (recipe === null) return null;
  const isOutsideItem = verdict.outsideItem !== undefined;
  const scrubbedLogArgs = scrubSecrets(formatted.logArgs);
  const hash = isOutsideItem
    ? argHash(toolName, {
        ...(typeof scrubbedLogArgs === "object" && scrubbedLogArgs !== null ? (scrubbedLogArgs as Record<string, unknown>) : {}),
        outsideItemHash: verdict.outsideItem!.hash,
      })
    : input.mcpDefHash !== undefined
      ? argHash(toolName, {
          ...(typeof scrubbedLogArgs === "object" && scrubbedLogArgs !== null ? (scrubbedLogArgs as Record<string, unknown>) : {}),
          mcpDefHash: input.mcpDefHash,
        })
      : argHash(toolName, scrubbedLogArgs);
  if (!isOutsideItem && !opts.holdAsks({ tool: toolName, argHash: hash })) return null;

  const earlier = earlierHold(db, runId, opts.sessionId ?? runId, hash);
  const refused = earlier?.answer === "no";
  const text = refused ? REFUSED_TEXT : earlier?.answer === "yes" ? APPROVED_TEXT : HELD_TEXT;
  const callerField = caller ? { caller } : {};
  const permission = verdict.permission ? { permission: verdict.permission } : {};
  const event = refused
    ? withLogWriteRetry("tool.denied.held", () =>
        appendEvent(db, runId, "tool.denied", { nodeId, tool: toolName, reason: "the person already said no to this call", refusedBy: "person", ...permission, ...callerField }, { parentId: proposalEventId, actor: "kernel" }))
    : withLogWriteRetry("action.held", () =>
        appendEvent(
          db,
          runId,
          "action.held",
          {
            nodeId,
            tool: toolName,
            proposalId: proposalEventId,
            argHash: hash,
            ...recipe,
            stateDigest: callStateDigest({
              tool: toolName,
              args: frozenArgs,
              abs: verdict.abs,
              scope: {
                projectRoot: opts.projectRoot ?? "",
                allowedRoots: opts.outsideRootPolicy?.allowedRoots ?? [],
                ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
              },
            }),
            askKind: verdict.amendmentRequired ? "amendment" : "tool",
            askScope: verdict.askScope,
            reason: verdict.reason,
            ...(verdict.abs ? { abs: verdict.abs } : {}),
            ...(typeof verdict.inProjectRoot === "boolean" ? { inProjectRoot: verdict.inProjectRoot } : {}),
            ...(verdict.classification?.outsideWrite === true ? { outsideWrite: true } : {}),
            ...(verdict.reversibility === "irreversible" ? { irreversible: true } : {}),
            ...(verdict.reviewReason ? { reviewReason: verdict.reviewReason } : {}),
            ...(verdict.effectiveEffectClass ? { effectClass: verdict.effectiveEffectClass } : {}),
            ...(verdict.outsideItem ? { outsideItem: verdict.outsideItem } : {}),
            ...(verdict.outsideItemCard ? { card: verdict.outsideItemCard } : {}),
            ...(input.mcpDefHash !== undefined ? { mcpDefHash: input.mcpDefHash } : {}),
            ...(replay ? { recheck: true } : {}),
            ...(earlier?.answer === "yes" ? { repeatOf: earlier.heldId } : {}),
            ...permission,
            ...callerField,
          },
          { parentId: proposalEventId, actor: "kernel" },
        ));
  if (toolCallId) noteAppended(rc, withLogWriteRetry("action.held.result", () => appendToolResult(rc, toolCallId, false, text, "harness")));
  pushObservation(rc.observations, { tool: toolName, ok: false, denied: true, error: text });
  return { result: { ok: false, denied: true, error: text, eventId: event.id } };
}
