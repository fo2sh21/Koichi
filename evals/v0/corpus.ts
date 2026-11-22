import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface CorpusFile {
  id: string;
  path: string;
  kind: string;
  summary: string;
  sha: string;
}

export interface CorpusQuery {
  q: string;
  gold: string | null;
  no_answer: boolean;
}

export const WANT: Readonly<Record<string, number>> = {
  invoices: 14,
  tickets: 14,
  manuals: 10,
  code: 8,
  diagrams: 4,
  none: 10,
};

export function fixtureDir(): string {
  return join(import.meta.dir, "corpus");
}

function parseLines(text: string): unknown[] {
  return text.split("\n").filter((l) => l.trim().length > 0).map((l) => JSON.parse(l));
}

export function loadCorpus(dir: string = fixtureDir()): { files: Map<string, CorpusFile>; queries: CorpusQuery[] } {
  const files = new Map<string, CorpusFile>();
  for (const r of parseLines(readFileSync(join(dir, "files.jsonl"), "utf8")) as CorpusFile[]) {
    files.set(r.id, r);
  }
  const queries = parseLines(readFileSync(join(dir, "queries.jsonl"), "utf8")) as CorpusQuery[];
  return { files, queries };
}

export function normPath(p: string): string {
  return p.replace(/\\/g, "/");
}

export function kindOf(q: CorpusQuery, files: Map<string, CorpusFile>): string {
  if (q.no_answer || q.gold === null) return "none";
  return normPath(files.get(q.gold)!.path).split("/")[1]!;
}

export function selectSubset(
  queries: CorpusQuery[],
  files: Map<string, CorpusFile>,
  want: Readonly<Record<string, number>> = WANT,
): CorpusQuery[] {
  const byKind = new Map<string, CorpusQuery[]>();
  for (const q of queries) {
    const k = kindOf(q, files);
    if (!byKind.has(k)) byKind.set(k, []);
    byKind.get(k)!.push(q);
  }
  const out: CorpusQuery[] = [];
  for (const [k, n] of Object.entries(want)) out.push(...(byKind.get(k) ?? []).slice(0, n));
  return out;
}

export function goldMarker(
  q: CorpusQuery,
  files: Map<string, CorpusFile>,
  readText: (rel: string) => string,
): string | null {
  if (q.no_answer || q.gold === null) return null;
  const rec = files.get(q.gold)!;
  const text = readText(normPath(rec.path));
  const kind = normPath(rec.path).split("/")[1]!;
  if (kind === "invoices") return text.match(/total: (\d+)/)![1]!;
  if (kind === "tickets") return text.match(/TKT-\d+/)![0]!;
  if (kind === "manuals") return rec.summary.split(" manual ")[1]!.split(" section")[0]!;
  if (kind === "code") return text.match(/def (\w+)/)![1]!;
  return text.match(/core-\d+/)![0]!;
}

export function isAbstain(final: string): boolean {
  return final.trim().toUpperCase().startsWith("ABSTAIN");
}

export function scoreFinal(
  q: CorpusQuery,
  files: Map<string, CorpusFile>,
  final: string,
  readText: (rel: string) => string,
): boolean {
  if (q.no_answer || q.gold === null) return isAbstain(final);
  const marker = goldMarker(q, files, readText);
  return marker !== null && final.toLowerCase().includes(marker.toLowerCase()) && !isAbstain(final);
}

export function fixtureText(dir: string): (rel: string) => string {
  return (rel: string) => readFileSync(join(dir, rel), "utf8");
}
