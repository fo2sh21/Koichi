import type { HeldAction } from "../../protocol/held.ts";
import type { DaemonConnection } from "./daemon.ts";
import type { RunState } from "./session-view.ts";

export interface HeldView {
  heldId: string;
  title: string;
  text: string;
  tool: string;
  reason: string;
  argHash: string;
  humanOnly: boolean;
  irreversible?: boolean;
  recheck?: boolean;
  detail: string;
  state: "waiting" | "approved" | "running";
}

export async function listHeld(connection: DaemonConnection, sessionId: string): Promise<HeldAction[]> {
  const res = await connection.request<{ held?: HeldAction[] }>("held.list", { sessionId });
  return Array.isArray(res.held) ? res.held : [];
}

function heldText(title: string, reason: string): string {
  return reason.length > 0 && reason !== title ? `${title}\n${reason}` : title;
}

export function toHeldView(h: HeldAction): HeldView {
  return {
    heldId: h.heldId,
    title: h.title,
    text: heldText(h.title, h.reason),
    tool: h.tool,
    reason: h.reason,
    argHash: h.argHash,
    humanOnly: h.humanOnly,
    ...(h.irreversible === true ? { irreversible: true } : {}),
    ...(h.recheck === true ? { recheck: true } : {}),
    detail: h.detail,
    state: h.state,
  };
}

export function heldRunState(base: RunState, held: readonly HeldAction[]): RunState {
  if (base === "needs_answer") return "needs_answer";
  if (held.some((h) => h.state === "approved" || h.state === "running")) return "running";
  if (base === "running") return "running";
  if (held.some((h) => h.state === "waiting")) return "needs_answer";
  return base;
}

export async function currentRunState(
  connection: DaemonConnection,
  tracker: { sessionId: string; view: { runState(): RunState } },
): Promise<RunState> {
  return heldRunState(tracker.view.runState(), await listHeld(connection, tracker.sessionId));
}
