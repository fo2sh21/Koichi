import { projectedTranscript } from "../../core/projections.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { loadTranscriptItem, type TranscriptItem } from "../../core/transcript.ts";
import { personMessages, scrubText } from "./input.ts";

const plain = (value: unknown): string => scrubText(typeof value === "string" ? value : JSON.stringify(value) ?? "").replace(/[\\/]+/g, "/");

/**
 * True when the arguments repeat something a recent tool result brought in. What the person wrote, or the agent had
 * already used before that result, does not count: results echo the call's own path. Unreadable history counts as true.
 */
export function argsRepeatResults(db: Database, runId: string, args: unknown): boolean {
  const items: TranscriptItem[] = [];
  try {
    for (const row of projectedTranscript(db, runId)) {
      if (row.superseded_by === null) items.push(loadTranscriptItem(db, row.blob_ref));
    }
  } catch {
    return true;
  }
  const wanted = plain(args);
  const person = personMessages(db, runId).map((m) => plain(m.text));
  let results = 0;
  for (let i = items.length - 1; i >= 0 && results < 3; i--) {
    const item = items[i]!;
    if (item.kind !== "tool_result") continue;
    results++;
    const tokens = plain(item.content).split(/[^A-Za-z0-9_./-]+/).filter((t) => t.length >= 12 && wanted.includes(t));
    if (tokens.length === 0) continue;
    const known = [...person];
    for (const earlier of items.slice(0, i)) {
      if (earlier.kind === "assistant") known.push(...earlier.toolCalls.map((c) => plain(c.args)));
    }
    if (tokens.some((t) => !known.some((text) => text.includes(t)))) return true;
  }
  return false;
}
