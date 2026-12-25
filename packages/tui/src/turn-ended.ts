import type { EventItem } from "../../../src/protocol/events.ts";
import type { Row } from "./rows.ts";

const REASON_TEXT: Record<string, string> = {
  unverified_effect: "its changes were not accepted; files it wrote stay on disk (/diff shows them)",
};

export function turnEndedRow(key: string, item: Extract<EventItem, { type: "turn.ended" }>): Row | null {
  if (item.status === "succeeded") return null;
  if (item.status === "interrupted") {
    const seen = item.reason ?? "";
    const internal = seen === "" || /^interrupted(\s+during\b[\s\S]*)?$/.test(seen);
    return { kind: "note", key, text: internal ? "interrupted" : seen.startsWith("paused (") ? `turn ${seen}` : `interrupted: ${seen}`, turnId: item.turnId };
  }
  const why = item.reason === undefined ? "" : `: ${REASON_TEXT[item.reason] ?? item.reason}`;
  const text = `turn ${item.status.replace("_", " ")}${why}`;
  if (item.status === "done_unverified") return { kind: "command-output", key, name: "turn", text, turnId: item.turnId };
  return { kind: "error", key, message: text };
}
