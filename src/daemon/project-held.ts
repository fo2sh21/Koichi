import type { LogEvent } from "../core/event-log.ts";
import type { EventItem } from "../protocol/events.ts";
import { askTitle } from "./ask-title.ts";
import { clip, finish, scrubText, toolTitle } from "./project-items.ts";
import type { ProjectOptions } from "./project.ts";
import { heldNeedsHuman, wireHeldId } from "./sessions/held-log.ts";

export function projectActionHeld(row: LogEvent, payload: Record<string, unknown>, opts: ProjectOptions): EventItem | null {
  const tool = typeof payload["tool"] === "string" ? payload["tool"] : "";
  // Already answered yes earlier in the turn: there is nothing new to ask.
  if (!tool || payload["repeatOf"] !== undefined) return null;
  const proposalId = Number(payload["proposalId"]);
  const proposal = opts.proposalArgs?.(proposalId) ?? null;
  const scope = typeof payload["askScope"] === "string" ? payload["askScope"] : undefined;
  return finish({
    type: "action.held",
    heldId: wireHeldId(row.id),
    turnId: row.run_id,
    itemId: String(proposalId),
    tool: clip(tool, 256),
    title: clip(askTitle(tool, proposal ? toolTitle(tool, proposal.args) : "", scope), 4096),
    argHash: payload["argHash"],
    reason: clip(scrubText(payload["reviewReason"] ?? payload["reason"]), 4096),
    humanOnly: heldNeedsHuman(payload),
    ...(payload["irreversible"] === true ? { irreversible: true } : {}),
    ...(payload["recheck"] === true ? { recheck: true } : {}),
  });
}

export function projectHeldAnswered(payload: Record<string, unknown>): EventItem | null {
  const by = payload["provenance"] as { clientId?: unknown; kind?: unknown; program?: unknown; human?: unknown } | undefined;
  const program = typeof by?.program === "string" && by.program.length > 0 ? by.program : undefined;
  return finish({
    type: "held.answered",
    heldId: wireHeldId(Number(payload["heldId"])),
    decision: payload["decision"],
    by: {
      clientId: typeof by?.clientId === "string" ? by.clientId : "user",
      kind: by?.kind === "agent" ? "agent" : "human",
      ...(program !== undefined ? { program, ...(by?.human === true ? { actsAsUser: true as const } : {}) } : {}),
    },
    ...(typeof payload["reason"] === "string" ? { reason: payload["reason"] } : {}),
  });
}
