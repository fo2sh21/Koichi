import type { SqlDb as Database } from "../../core/sqlite.ts";
import { loadTranscriptItem } from "../../core/transcript.ts";
import { chainHops } from "../fold/hops.ts";

export interface UserMessage {
  seq: number;
  text: string;
}

interface AppendMeta {
  itemKind?: unknown;
  source?: unknown;
  blobRef?: unknown;
  humanText?: unknown;
}

export function chainUserMessages(db: Database, runId: string): UserMessage[] {
  const out: UserMessage[] = [];
  for (const hop of chainHops(db, runId)) {
    const rows = db
      .query("SELECT seq, payload FROM events WHERE run_id = ? AND seq < ? AND kind = 'transcript.append' AND actor = 'kernel' ORDER BY seq")
      .all(hop.runId, hop.until) as { seq: number; payload: string }[];
    for (const r of rows) {
      let items: AppendMeta[];
      try {
        items = ((JSON.parse(r.payload) as { items?: unknown }).items ?? []) as AppendMeta[];
      } catch {
        continue;
      }
      if (!Array.isArray(items)) continue;
      const texts: string[] = [];
      for (const m of items) {
        if (m?.itemKind !== "user_text" || m.source !== "user") continue;
        if (typeof m.humanText === "string") {
          if (m.humanText !== "") texts.push(m.humanText);
          continue;
        }
        if (typeof m.blobRef !== "string") continue;
        const item = loadTranscriptItem(db, m.blobRef);
        if (item.kind === "user_text") texts.push(item.text);
      }
      if (texts.length > 0) out.push({ seq: hop.base + r.seq, text: texts.join("\n\n") });
    }
  }
  return out;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const endsAt = (text: string, i: number): boolean => text[i] === "\n" || (/[.!?;]/.test(text[i]!) && (i + 1 === text.length || /\s/.test(text[i + 1]!)));

// A fragment can drop a negation ("use 24h" from "Do not use 24h"), so the pin is always the whole sentence around the match.
export function enclosingSentences(text: string, quote: string): string | null {
  const words = quote.trim().split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return null;
  const lead = /^[\p{L}\p{N}_]/u.test(words[0]!) ? "(?<![\\p{L}\\p{N}_])" : "";
  const trail = /[\p{L}\p{N}_]$/u.test(words[words.length - 1]!) ? "(?![\\p{L}\\p{N}_])" : "";
  const m = new RegExp(`${lead}${words.map(escapeRe).join("\\s+")}${trail}`, "u").exec(text);
  if (m === null) return null;
  let start = m.index;
  while (start > 0 && !endsAt(text, start - 1)) start--;
  let end = m.index + m[0].length;
  while (end < text.length && !endsAt(text, end - 1) && text[end] !== "\n") end++;
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

export type QuoteCheck = { ok: true; seq: number; text: string } | { ok: false; reason: string; userMessages: UserMessage[] };

export function checkUserQuote(db: Database, runId: string, quote: string, seq?: number): QuoteCheck {
  const messages = chainUserMessages(db, runId);
  const candidates = seq === undefined ? [...messages].reverse() : messages.filter((m) => m.seq === seq);
  for (const m of candidates) {
    const text = enclosingSentences(m.text, quote);
    if (text !== null) return { ok: true, seq: m.seq, text };
  }
  const reason =
    seq !== undefined && candidates.length === 0
      ? `#${seq} is not a user message`
      : `the quote is not word for word in ${seq === undefined ? "any user message" : `the user message at #${seq}`}`;
  return { ok: false, reason, userMessages: messages };
}
