import { Database } from "bun:sqlite";
import { buildFoldCard, type FoldEntry, type FoldEvent } from "../../src/context/fold/index-build.ts";
import { historyFind, type HistoryFilter } from "../../src/context/fold/history.ts";
import { renderCard } from "../../src/context/fold/render.ts";

const RAW_KINDS = new Set(["tool.proposed", "tool.result", "tool.denied", "verifier.passed", "verifier.failed"]);

export function segment(events: readonly FoldEvent[], perFold: number): FoldEvent[][] {
  const folds: FoldEvent[][] = [];
  let cur: FoldEvent[] = [];
  let results = 0;
  for (const e of events) {
    cur.push(e);
    if (e.kind === "tool.result" && ++results % perFold === 0) {
      folds.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) folds.push(cur);
  return folds;
}

function keyFilter(e: FoldEntry): HistoryFilter | null {
  if (e.kind === "read" || e.kind === "edit") return { kind: e.kind, path: e.path };
  if (e.kind === "cmd") return { kind: "cmd", text: e.command };
  if (e.kind === "error") return { kind: "error", text: e.first };
  return null;
}

export interface FoldStats {
  runId: string;
  folds: number;
  rawChars: number;
  cardChars: number;
  entries: number;
  probes: number;
  hits: number;
  meanCandidates: number;
}

export function measureRun(runId: string, events: readonly FoldEvent[], perFold: number): FoldStats {
  const folds = segment(events, perFold);
  let rawChars = 0;
  let cardChars = 0;
  let entries = 0;
  const all: FoldEntry[] = [];
  folds.forEach((f, i) => {
    rawChars += f.filter((e) => RAW_KINDS.has(e.kind)).reduce((n, e) => n + e.payload.length, 0);
    const card = buildFoldCard(f);
    cardChars += renderCard(card, `${i + 1}`).length;
    entries += card.entries.length;
    all.push(...card.entries);
  });
  let probes = 0;
  let hits = 0;
  let candidates = 0;
  for (const e of all) {
    const f = keyFilter(e);
    if (f === null) continue;
    probes++;
    const found = historyFind(all, f, 1_000);
    candidates += found.length;
    if (found.some((x) => x.seq === e.seq)) hits++;
  }
  return { runId, folds: folds.length, rawChars, cardChars, entries, probes, hits, meanCandidates: probes > 0 ? candidates / probes : 0 };
}

if (import.meta.main) {
  const dbPath = process.argv[2];
  const perFold = Number(process.argv[3] ?? "10");
  if (dbPath === undefined) throw new Error("usage: fold-spike.ts <db copy> [toolResultsPerFold]");
  const db = new Database(dbPath, { readonly: true });
  const runs = db.query("SELECT run_id, count(*) n FROM events WHERE kind = 'tool.result' GROUP BY run_id HAVING n >= ? ORDER BY n DESC").all(perFold) as { run_id: string }[];
  for (const r of runs) {
    const events = db.query("SELECT id, seq, kind, payload FROM events WHERE run_id = ? ORDER BY seq").all(r.run_id) as FoldEvent[];
    console.log(JSON.stringify(measureRun(r.run_id, events, perFold)));
  }
}
