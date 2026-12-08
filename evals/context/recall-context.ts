import type { Database } from "bun:sqlite";
import { historyExpand, historyFind, type HistoryFilter } from "../../src/context/fold/history.ts";
import { buildFoldCard, type FoldEntry, type FoldEvent } from "../../src/context/fold/index-build.ts";
import { renderCard, renderEntry } from "../../src/context/fold/render.ts";
import { segment } from "./fold-spike.ts";

export interface RecallTask {
  id: string;
  runId: string;
  question: string;
  mustMatch: string[];
  probe: string;
  leak?: string[];
}

export interface RunHistory {
  events: FoldEvent[];
  entries: FoldEntry[];
  cards: string;
  summary: string;
}

const PER_FOLD = 10;

function latestSummary(db: Database, runId: string): string {
  const rows = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'transcript.rewrite' ORDER BY seq").all(runId) as { payload: string }[];
  let ref: string | null = null;
  for (const r of rows) {
    const p = JSON.parse(r.payload) as { kind?: string; items?: { itemKind?: string; blobRef?: string }[] };
    if (p.kind !== "compaction") continue;
    ref = p.items?.find((i) => i.itemKind === "summary")?.blobRef ?? ref;
  }
  if (ref === null) return "";
  const b = db.query("SELECT bytes FROM blob_store WHERE hash = ?").get(ref) as { bytes: Uint8Array } | null;
  if (b === null) return "";
  const v = JSON.parse(Buffer.from(b.bytes).toString("utf8")) as { text?: string };
  return v.text ?? "";
}

export function loadHistory(db: Database, runId: string): RunHistory {
  const events = db.query("SELECT id, seq, kind, payload FROM events WHERE run_id = ? ORDER BY seq").all(runId) as FoldEvent[];
  const entries: FoldEntry[] = [];
  const cards = segment(events, PER_FOLD).map((f, i) => {
    const card = buildFoldCard(f);
    entries.push(...card.entries);
    return renderCard(card, `${i + 1}`);
  });
  return { events, entries, cards: cards.join("\n\n"), summary: latestSummary(db, runId) };
}

export interface TaskCheck {
  id: string;
  ok: boolean;
  problems: string[];
  goldSeqs: number[];
  reachableSeqs: number[];
  needsPaging: boolean;
}

export function checkTask(t: RecallTask, h: RunHistory, cap: number): TaskCheck {
  const probe = new RegExp(t.probe);
  const problems: string[] = [];
  const must = t.mustMatch.map((m) => new RegExp(m, "i"));
  if (probe.test(h.cards)) problems.push("probe in cards");
  if (probe.test(h.summary)) problems.push("probe in summary");
  if (probe.test(t.question)) problems.push("probe in question");
  for (const l of t.leak ?? []) {
    const re = new RegExp(l, "i");
    if (re.test(h.summary)) problems.push(`leak ${l} in summary`);
    if (re.test(h.cards)) problems.push(`leak ${l} in cards`);
  }
  if (must.every((m) => m.test(t.question))) problems.push("answer in question");
  const goldSeqs = h.events.filter((e) => probe.test(e.payload)).map((e) => e.seq);
  const reachableSeqs = h.events.filter((e) => probe.test(e.payload.slice(0, cap))).map((e) => e.seq);
  if (goldSeqs.length === 0) problems.push("probe matches no event");
  return { id: t.id, ok: problems.length === 0, problems, goldSeqs, reachableSeqs, needsPaging: goldSeqs.length > 0 && reachableSeqs.length === 0 };
}

export function runFind(h: RunHistory, args: HistoryFilter & { limit?: number }): string {
  const { limit, ...f } = args;
  const found = historyFind(h.entries, f, Math.min(limit ?? 20, 50));
  return found.length === 0 ? "no matches" : found.map(renderEntry).join("\n");
}

export function runExpand(h: RunHistory, seq: number, cap: number, args: Record<string, unknown> = {}): string {
  const opts = {
    ...(typeof args["offset"] === "number" ? { offset: args["offset"] } : {}),
    ...(typeof args["grep"] === "string" ? { grep: args["grep"] } : {}),
  };
  const x = historyExpand(h.events, seq, cap, opts);
  if (x === null) return `no event at seq ${seq}`;
  const head = x.matches !== undefined
    ? `#${x.seq} ${x.kind} total=${x.total} grep matches=${x.matches}${x.truncated ? " (windows cut at cap)" : ""}`
    : `#${x.seq} ${x.kind} total=${x.total} chars ${x.offset}-${x.offset + x.content.length}${x.truncated ? " (more: pass offset)" : ""}`;
  return `${head}\n${x.content}`;
}
