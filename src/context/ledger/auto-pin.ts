import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { chainHops } from "../fold/hops.ts";
import { isScopedMessage, isScopedSentence } from "./extract.ts";
import { chainUserMessages, enclosingSentences, type UserMessage } from "./quote.ts";
import { addLedgerEntry, readLedger } from "./store.ts";
import { isTaskRequest } from "./task-request.ts";

export const SCANNED_KIND = "ledger.scanned";
const MAX_INPUT_CHARS = 120_000;
const MAX_PINS = 12;

export const AUTO_PIN_PROMPT = [
  "Below are the user's messages from a coding session, each with its #seq.",
  "List every decision, correction or standing requirement the user stated for the work: a choice of design, value, limit, format or behaviour, or a change to an earlier plan.",
  "Skip questions, pasted logs, tickets, data and code, and instructions that only apply to one moment (\"don't write anything yet\", \"don't change code, just tell me\").",
  "Skip task requests: asking for one change, fix, feature or command (\"Add a helper to format.ts\", \"Run the tests\", \"Keep it small\") is work to do, not a decision. Pin only what should still hold after that task is done.",
  'Reply with JSON only: {"pins":[{"seq":<#seq>,"quote":"<words copied exactly from that message>"}]}. Reply {"pins":[]} if there are none.',
].join("\n");

export function scannedUpTo(db: Database, runId: string): number {
  let upTo = -1;
  for (const hop of chainHops(db, runId)) {
    const rows = db.query("SELECT payload FROM events WHERE run_id = ? AND seq < ? AND kind = ?").all(hop.runId, hop.until, SCANNED_KIND) as { payload: string }[];
    for (const r of rows) {
      const n = (JSON.parse(r.payload) as { upTo?: unknown }).upTo;
      if (typeof n === "number" && n > upTo) upTo = n;
    }
  }
  return upTo;
}

// Decisions sit in short messages and pastes are long, so a tight budget trims the longest messages rather than dropping old ones.
export function messageCap(lengths: readonly number[], budget: number): number {
  const sorted = [...lengths].sort((a, b) => a - b);
  let left = budget;
  for (let i = 0; i < sorted.length; i++) {
    const share = Math.floor(left / (sorted.length - i));
    if (sorted[i]! > share) return share;
    left -= sorted[i]!;
  }
  return Infinity;
}

function trim(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const half = Math.max(0, Math.floor((cap - 60) / 2));
  return `${text.slice(0, half)}\n[... ${text.length - 2 * half} chars omitted ...]\n${text.slice(text.length - half)}`;
}

export function autoPinInput(messages: readonly UserMessage[]): string {
  const cap = messageCap(messages.map((m) => m.text.length), MAX_INPUT_CHARS);
  return `${AUTO_PIN_PROMPT}\n\n${messages.map((m) => `#${m.seq}:\n${trim(m.text, cap)}`).join("\n\n")}`;
}

export function parsePins(reply: string): { seq: number; quote: string }[] {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  try {
    const pins = (JSON.parse(reply.slice(start, end + 1)) as { pins?: unknown }).pins;
    if (!Array.isArray(pins)) return [];
    return pins
      .filter((p): p is { seq: number; quote: string } => typeof p?.seq === "number" && typeof p?.quote === "string" && p.quote.trim().length >= 3)
      .slice(0, MAX_PINS);
  } catch {
    return [];
  }
}

export interface AutoPinResult {
  scanned: number;
  proposed: number;
  pinned: string[];
}

// Pins go through the same verbatim check as note_decision, so a model reply can only pin what the user actually wrote.
export async function autoPinDecisions(db: Database, runId: string, ask: (prompt: string) => Promise<string | null>): Promise<AutoPinResult> {
  const from = scannedUpTo(db, runId);
  const all = chainUserMessages(db, runId);
  const fresh = all.filter((m) => m.seq > from);
  if (fresh.length === 0) return { scanned: 0, proposed: 0, pinned: [] };
  const reply = await ask(autoPinInput(fresh));
  if (reply === null) return { scanned: fresh.length, proposed: 0, pinned: [] };
  const proposals = parsePins(reply);
  const pinned: string[] = [];
  const scope = { runId };
  for (const p of proposals) {
    const ordered = [...fresh.filter((m) => m.seq === p.seq), ...fresh.filter((m) => m.seq !== p.seq)];
    const msg = ordered.find((m) => enclosingSentences(m.text, p.quote) !== null);
    const text = msg ? enclosingSentences(msg.text, p.quote) : null;
    if (!msg || text === null || isScopedSentence(text) || isTaskRequest(text) || isScopedMessage(paragraphOf(msg.text, text))) continue;
    if (readLedger(db, scope).active.some((e) => e.text === text)) continue;
    const { added } = addLedgerEntry(db, runId, scope, { kind: "decision", text, source: "auto_extract", seq: msg.seq });
    if (added) pinned.push(text);
  }
  appendEvent(db, runId, SCANNED_KIND, { upTo: fresh[fresh.length - 1]!.seq, proposed: proposals.length, pinned: pinned.length }, { actor: "kernel" });
  return { scanned: fresh.length, proposed: proposals.length, pinned };
}

// One stored user message can hold several turns joined by blank lines; "before any code" scopes only its own paragraph.
function paragraphOf(text: string, sentence: string): string {
  const flat = (s: string) => s.replace(/\s+/g, " ");
  return text.split(/\n\s*\n/).find((p) => flat(p).includes(sentence)) ?? text;
}
