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
        if (m?.itemKind !== "user_text" || m.source !== "user" || typeof m.blobRef !== "string") continue;
        const item = loadTranscriptItem(db, m.blobRef);
        if (item.kind === "user_text") texts.push(item.text);
      }
      if (texts.length > 0) out.push({ seq: hop.base + r.seq, text: texts.join("\n\n") });
    }
  }
  return out;
}

const norm = (s: string): string => s.replace(/\s+/g, " ").trim();

export type QuoteCheck = { ok: true; seq: number } | { ok: false; reason: string; userMessages: UserMessage[] };

export function checkUserQuote(db: Database, runId: string, quote: string, seq?: number): QuoteCheck {
  const messages = chainUserMessages(db, runId);
  const q = norm(quote);
  const candidates = seq === undefined ? [...messages].reverse() : messages.filter((m) => m.seq === seq);
  const hit = q.length > 0 ? candidates.find((m) => norm(m.text).includes(q)) : undefined;
  if (hit) return { ok: true, seq: hit.seq };
  const reason =
    seq !== undefined && candidates.length === 0
      ? `#${seq} is not a user message`
      : `the quote is not word for word in ${seq === undefined ? "any user message" : `the user message at #${seq}`}`;
  return { ok: false, reason, userMessages: messages };
}
