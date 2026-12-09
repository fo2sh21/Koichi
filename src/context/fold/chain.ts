import type { SqlDb as Database } from "../../core/sqlite.ts";
import { buildFoldCard, type FoldEntry, type FoldEvent } from "./index-build.ts";
import { cardGroups, fitCards, type CardGroup } from "./merge.ts";
import { renderCard } from "./render.ts";

export const HISTORY_TOOL_NAMES: ReadonlySet<string> = new Set(["history_find", "history_expand", "context_list", "context_expand", "context_fold", "context_file"]);

const MAX_HOPS = 32;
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

function handoverFrom(db: Database, runId: string, until: number): { fromRunId: string; cut?: number } | null {
  const row = db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.handover' AND actor = 'kernel' AND seq < ? ORDER BY seq LIMIT 1")
    .get(runId, until) as { payload: string } | null;
  if (row === null) return null;
  try {
    const p = JSON.parse(row.payload) as { fromRunId?: unknown; cut?: { seq?: unknown } };
    if (typeof p.fromRunId !== "string") return null;
    return typeof p.cut?.seq === "number" ? { fromRunId: p.fromRunId, cut: p.cut.seq } : { fromRunId: p.fromRunId };
  } catch {
    return null;
  }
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

// A fork's source run also holds the recorded continuation past the cut, so events at or after the cut must never be read.
// Seqs continue across runs (each run's seq is offset past the previous run's last seq) so a #seq names one event.
export function chainHistory(db: Database, runId: string): ChainHistory {
  const hops: { runId: string; until: number }[] = [];
  let cur: { runId: string; until: number } | null = { runId, until: Number.MAX_SAFE_INTEGER };
  while (cur !== null && hops.length < MAX_HOPS) {
    hops.push(cur);
    const h = handoverFrom(db, cur.runId, cur.until);
    cur = h === null ? null : { runId: h.fromRunId, until: h.cut ?? Number.MAX_SAFE_INTEGER };
  }
  const events: FoldEvent[] = [];
  let base = 0;
  let offset = 0;
  const placed: ChainHop[] = [];
  for (const hop of hops.reverse()) {
    offset = base;
    placed.push({ ...hop, offset });
    const rows = db
      .query("SELECT id, seq, kind, payload FROM events WHERE run_id = ? AND seq < ? ORDER BY seq")
      .all(hop.runId, hop.until) as FoldEvent[];
    let last = base - 1;
    for (const r of rows) {
      last = base + r.seq;
      if (!isHistoryToolEvent(r)) events.push({ ...r, seq: last });
    }
    base = last + 1;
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

export function appendHistoryCards(text: string, cards: string): string {
  if (cards.length === 0) return text;
  return `${text}\n\n${CARDS_OPEN}\nEarlier tool actions, one line each. history_expand with a #seq shows the full output; history_find searches by kind, path or text.\n${cards}\n${CARDS_CLOSE}`;
}

export function stripHistoryCards(text: string): string {
  return text.replace(/\n*<fold-cards>[\s\S]*?<\/fold-cards>\n*/g, "");
}
