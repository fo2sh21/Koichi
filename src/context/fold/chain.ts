import type { SqlDb as Database } from "../../core/sqlite.ts";
import { chainHops } from "./hops.ts";
import { buildFoldCard, type FoldEntry, type FoldEvent } from "./index-build.ts";
import { cardGroups, fitCards, type CardGroup } from "./merge.ts";
import { escapeCarryFraming } from "./read-carry.ts";
import { renderCard } from "./render.ts";

export const HISTORY_TOOL_NAMES: ReadonlySet<string> = new Set(["history_find", "history_expand", "context_list", "context_expand", "context_fold", "context_file"]);

const PER_FOLD = 10;
const CARDS_MAX_CHARS = 8_000;

export interface ChainHistory {
  events: FoldEvent[];
  entries: FoldEntry[];
  offset: number;
  hops: ChainHop[];
}

export interface ChainHop {
  runId: string;
  until: number;
  offset: number;
}

function isHistoryToolEvent(e: FoldEvent): boolean {
  if (!e.kind.startsWith("tool.")) return false;
  try {
    const tool = (JSON.parse(e.payload) as { tool?: unknown }).tool;
    return typeof tool === "string" && HISTORY_TOOL_NAMES.has(tool);
  } catch {
    return false;
  }
}

export function segment(events: readonly FoldEvent[]): FoldEvent[][] {
  const folds: FoldEvent[][] = [];
  let cur: FoldEvent[] = [];
  let results = 0;
  for (const e of events) {
    cur.push(e);
    if (e.kind === "tool.result" && ++results % PER_FOLD === 0) {
      folds.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) folds.push(cur);
  return folds;
}

export function chainHistory(db: Database, runId: string): ChainHistory {
  const events: FoldEvent[] = [];
  let offset = 0;
  const placed: ChainHop[] = [];
  for (const hop of chainHops(db, runId)) {
    offset = hop.base;
    placed.push({ runId: hop.runId, until: hop.until, offset });
    const rows = db
      .query("SELECT id, seq, kind, payload FROM events WHERE run_id = ? AND seq < ? ORDER BY seq")
      .all(hop.runId, hop.until) as FoldEvent[];
    for (const r of rows) if (!isHistoryToolEvent(r)) events.push({ ...r, seq: hop.base + r.seq });
  }
  const entries: FoldEntry[] = [];
  for (const f of segment(events)) entries.push(...buildFoldCard(f).entries);
  return { events, entries, offset, hops: placed };
}

export function historyCardGroups(h: ChainHistory): CardGroup[] {
  return cardGroups(segment(h.events).map((f) => buildFoldCard(f)), CARDS_MAX_CHARS, renderCard);
}

export function historyCards(h: ChainHistory): string {
  const cards = fitCards(segment(h.events).map((f) => buildFoldCard(f)), CARDS_MAX_CHARS, renderCard);
  const kept: string[] = [];
  let used = 0;
  for (let i = cards.length - 1; i >= 0; i--) {
    if (used + cards[i]!.length > CARDS_MAX_CHARS) break;
    kept.unshift(cards[i]!);
    used += cards[i]!.length;
  }
  return kept.join("\n\n");
}

const CARDS_OPEN = "<fold-cards>";
const CARDS_CLOSE = "</fold-cards>";
const FRAMED_TAGS: readonly (readonly [string, string])[] = [
  [CARDS_OPEN, CARDS_CLOSE],
  ["<recall-pointer>", "</recall-pointer>"],
  ["<files-read>", "</files-read>"],
  ["<read-ranges>", "</read-ranges>"],
];

export function appendHistoryCards(text: string, cards: string): string {
  if (cards.length === 0) return text;
  const safe = FRAMED_TAGS.reduce((body, [open, close]) => escapeCarryFraming(body, open, close), cards);
  return `${text}\n\n${CARDS_OPEN}\nEarlier tool actions, one line each. history_expand with a #seq shows the full output; history_find searches by kind, path or text.\n${safe}\n${CARDS_CLOSE}`;
}

export function stripHistoryCards(text: string): string {
  return text.replace(/\n*<fold-cards>[\s\S]*?<\/fold-cards>\n*/g, "");
}
