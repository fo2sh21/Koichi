import type { LedgerEntry } from "./ledger.ts";

const STOPWORDS = new Set(
  (
    "the and for are but not you your yours with this that these those from into onto over under than then them they their there here " +
    "was were will would should could can cannot must may might shall have has had having does did doing done its it's our ours ourselves " +
    "what when where which who whom why how all any each every some such only own same other more most less few very too also just " +
    "about above after again against before below between both during further once off out until upon while because like make made " +
    "always never dont don't please sure avoid stop keep let use using used need needs want wants get got yes okay one two three " +
    "file files user agent thing things way want instead rather still even ever really actually"
  ).split(" "),
);

const UNITS: Record<string, string> = {
  ms: "time", millisecond: "time", s: "time", sec: "time", second: "time", m: "time", min: "time", minute: "time",
  h: "time", hr: "time", hour: "time", d: "time", day: "time", w: "time", week: "time", month: "time", year: "time",
  b: "size", kb: "size", mb: "size", gb: "size", byte: "size", char: "size", character: "size", line: "size",
  "%": "ratio", percent: "ratio", bp: "ratio", bps: "ratio",
  attempt: "count", try: "count", tries: "count", retry: "count", retries: "count", request: "count", time: "count", use: "count", per: "rate",
};

const MEASURED = new Set(["time", "size", "ratio"]);
const QUANTITY = /(?<![a-z0-9.])(\d+(?:\.\d+)?)\s*(%|[a-z]+)?/g;
const WORD = /[a-z][a-z0-9]*/g;

function stem(w: string): string {
  if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  return w;
}

export interface Terms {
  words: Set<string>;
  quantities: Set<string>;
}

export function terms(text: string): Terms {
  const lower = text.toLowerCase();
  const words = new Set<string>();
  const quantities = new Set<string>();
  for (const [, num, unit] of lower.matchAll(QUANTITY)) {
    const dim = unit !== undefined ? UNITS[stem(unit)] : undefined;
    if (dim === undefined) continue;
    quantities.add(`${num}:${dim}`);
    if (MEASURED.has(dim)) quantities.add(`dim:${dim}`);
  }
  for (const [w] of lower.matchAll(WORD)) {
    if (w.length < 3 || STOPWORDS.has(w)) continue;
    const s = stem(w);
    if (!STOPWORDS.has(s)) words.add(s);
  }
  return { words, quantities };
}

function shared(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
}

export function isRelevant(entry: Terms, file: Terms): boolean {
  const words = shared(entry.words, file.words);
  return words >= 2 || (words >= 1 && shared(entry.quantities, file.quantities) >= 1);
}

export function relevantEntries(entries: readonly LedgerEntry[], content: string): LedgerEntry[] {
  const file = terms(content);
  return entries.filter((e) => e.source !== "instruction_file" && isRelevant(terms(e.text), file));
}

const NOTE_NAMES = /^(spec|plan|notes|todo|design)(\.[^/]*)?$/i;
const NOTE_EXT = /\.(md|markdown|txt|rst)$/i;

export function isNotesFile(relPath: string): boolean {
  const p = relPath.replace(/\\/g, "/");
  const base = p.slice(p.lastIndexOf("/") + 1);
  return NOTE_EXT.test(base) || NOTE_NAMES.test(base) || p.startsWith("docs/") || p.includes("/docs/");
}

const NAMED = /(?:[\w.-]+[\\/])*[\w-][\w.-]*\.[A-Za-z][\w]{0,9}|\b(?:SPEC|PLAN|NOTES|TODO|DESIGN)\b/g;

export function namedPaths(text: string): string[] {
  const out: string[] = [];
  for (const [m] of text.matchAll(NAMED)) {
    const p = m.replace(/[.]+$/, "");
    if (p !== "" && !out.includes(p)) out.push(p);
  }
  return out;
}

export interface RelevanceHit {
  path: string;
  hash: string;
  entries: LedgerEntry[];
  trigger: "prompt" | "read";
}
