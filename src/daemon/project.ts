import type { ToolRegistry } from "../tools/registry.ts";
import type { LogEvent } from "../core/event-log.ts";
import type { EventItem } from "../protocol/events.ts";
import {
  parsePayload,
  projectAskResolved,
  projectCompaction,
  projectRunPaused,
  projectRunTerminal,
  projectToolApproved,
  projectToolDenied,
  projectToolProposed,
  projectToolResult,
  projectToolReviewed,
  projectVerifier,
} from "./project-items.ts";
import { projectActionHeld, projectHeldAnswered } from "./project-held.ts";
import { projectTranscriptAppend, projectTranscriptRewrite } from "./project-transcript.ts";

export interface ProjectOptions {
  loadBlob?: (ref: string) => unknown;
  proposalArgs?: (proposalEventId: number) => { tool: string; args: unknown } | null;
  /** Without it a proposal's tool is unknown, so its ask is never offered as grantable or session-allowable. */
  registry?: ToolRegistry;
  pausedProposalBefore?: (runId: string, rowId: number) => number | null;
  pausedEventBefore?: (runId: string, rowId: number) => number | null;
  /** Ask id of a run.paused row, unique even when a proposal pauses again. */
  pauseAskIdFor?: (runId: string, pauseEventId: number, proposalId: number | null) => string | null;
  /** Ask id of the latest run.paused row before rowId, for ask.resolved rows. */
  pausedAskBefore?: (runId: string, rowId: number) => string | null;
}

export function projectEvent(row: LogEvent, opts: ProjectOptions = {}): EventItem | null {
  return projectEvents(row, opts)[0] ?? null;
}

export function projectEvents(row: LogEvent, opts: ProjectOptions = {}): EventItem[] {
  const payload = parsePayload(row);
  if (!payload) return [];
  if (row.kind === "transcript.append") return projectTranscriptAppend(row, payload, opts);
  const one = projectSingle(row, payload, opts);
  return one ? [one] : [];
}

function projectSingle(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): EventItem | null {
  switch (row.kind) {
    case "tool.proposed":
      return projectToolProposed(row, payload);
    case "tool.result":
      return projectToolResult(row, payload);
    case "tool.denied":
      return projectToolDenied(row, payload, opts);
    case "action.held":
      return projectActionHeld(row, payload, opts);
    case "held.answered":
      return projectHeldAnswered(payload);
    case "tool.approved":
      return projectToolApproved(row, payload, opts);
    case "approval.reviewed":
      return projectToolReviewed(row, payload);
    case "run.paused":
      return projectRunPaused(row, payload, opts);
    case "ask.resolved":
      return projectAskResolved(row, payload, opts);
    case "run.completed":
    case "run.failed":
    case "run.done_unverified":
    case "run.interrupted":
      return projectRunTerminal(row, payload);
    case "verifier.passed":
    case "verifier.failed":
      return projectVerifier(row, payload);
    case "governor.compacted":
      return projectCompaction(row, payload);
    case "skill.opened": {
      const name = payload.name;
      const who = payload.who;
      if (typeof name !== "string" || name.length === 0) return null;
      if (who !== "model" && who !== "user" && who !== "compaction") return null;
      return { type: "skill.opened", name: name.slice(0, 256), who };
    }
    case "transcript.rewrite":
      return projectTranscriptRewrite(row, payload);
    case "session.renamed":
      return typeof payload.title === "string" ? { type: "session.updated", fields: { title: payload.title } } : null;
    case "session.mode_changed":
      return typeof payload.mode === "string" ? { type: "session.updated", fields: { mode: payload.mode } } : null;
    case "session.model_changed": {
      const fields: Record<string, unknown> = {};
      if (typeof payload.model === "string") fields.model = payload.model;
      if (typeof payload.effort === "string") fields.effort = payload.effort;
      return { type: "session.updated", fields };
    }
    case "session.archived":
      return { type: "session.updated", fields: { archived: true } };
    case "session.unarchived":
      return { type: "session.updated", fields: { archived: false } };
    case "session.rewound": {
      if (typeof payload.runId !== "string" || typeof payload.cutSeq !== "number") return null;
      return {
        type: "session.updated",
        fields: {
          rewound: {
            turnId: payload.runId,
            cutSeq: payload.cutSeq,
            ...(typeof payload.cutEventId === "number" ? { cutEventId: payload.cutEventId } : {}),
          },
        },
      };
    }
    case "command.output": {
      if (typeof payload.name !== "string" || typeof payload.text !== "string") return null;
      return {
        type: "command.output",
        ...(typeof payload.turnId === "string" ? { turnId: payload.turnId } : {}),
        name: payload.name,
        text: payload.text,
      };
    }
    default:
      return null;
  }
}
