import { pickDiagnostics } from "./diagnostic-lines.ts";

export const SPILL_THRESHOLD = 8000;
export const SPILL_BANNER_PREFIX = "[output spilled: ";
const MAX_LINE = 500;

interface Limits {
  head: number;
  tail: number;
  diagnostic: number;
  line: number;
}

const FULL: Limits = { head: 30, tail: 25, diagnostic: 60, line: MAX_LINE };
const TIGHTER: readonly Limits[] = [
  { head: 30, tail: 25, diagnostic: 60, line: 250 },
  { head: 15, tail: 25, diagnostic: 60, line: 250 },
  { head: 15, tail: 25, diagnostic: 60, line: 160 },
  { head: 10, tail: 20, diagnostic: 60, line: 120 },
  { head: 10, tail: 20, diagnostic: 40, line: 120 },
  { head: 5, tail: 15, diagnostic: 30, line: 120 },
  { head: 5, tail: 10, diagnostic: 20, line: 120 },
  { head: 3, tail: 8, diagnostic: 10, line: 100 },
  { head: 2, tail: 4, diagnostic: 5, line: 80 },
];

export interface SpillOptions {
  blobReadable?: boolean;
  /** What context_expand takes to show the whole output. */
  handle?: string;
  partial?: boolean;
  /** Top-level JSON fields kept whole while any limit step fits; shortened like other fields only if none does. */
  keep?: readonly string[];
  /** Limits get tighter until this accepts the text; the tightest text is returned if none does. Lists of records are not tightened. */
  fits?: (text: string) => boolean;
}

function clip(line: string, max: number): string {
  return line.length > max ? `${line.slice(0, max)} …[+${line.length - max} chars]` : line;
}

function elideTo(text: string, limits: Limits, blobRef?: string, opts?: SpillOptions): string {
  const lines = text.split("\n");
  const head = lines.slice(0, limits.head);
  const tailStart = Math.max(limits.head, lines.length - limits.tail);
  const tail = lines.slice(tailStart);
  const middle = lines.slice(limits.head, tailStart);
  const diagnostic = pickDiagnostics(middle, limits.diagnostic);
  const omitted = middle.length - diagnostic.length;
  const stored = opts?.blobReadable && blobRef ? `full text in blob ${blobRef}` : "output was truncated";
  const recall = opts?.handle ? `; context_expand("${opts.handle}") shows ${opts.partial ? "all that was kept" : "it all"}` : "";
  const banner = `${SPILL_BANNER_PREFIX}${text.length} chars, ${lines.length} lines; ${stored}${recall}; showing the first ${head.length} lines, ${diagnostic.length} diagnostic lines from the ${middle.length} in between, and the last ${tail.length} lines]`;
  const show = (l: string): string => clip(l, limits.line);
  return [
    banner,
    ...head.map(show),
    ...(middle.length > 0 ? [`[… ${omitted} lines omitted …]`] : []),
    ...diagnostic.map(show),
    ...tail.map(show),
  ].join("\n");
}

function firstFitting(render: (limits: Limits) => string, fits: SpillOptions["fits"]): string {
  let text = render(FULL);
  if (!fits) return text;
  for (const limits of TIGHTER) {
    if (fits(text)) return text;
    text = render(limits);
  }
  return text;
}

/** Pure: the same text, ref and options always give the same bytes. */
export function elide(text: string, blobRef?: string, opts?: SpillOptions): string {
  return firstFitting((limits) => elideTo(text, limits, blobRef, opts), opts?.fits);
}

const FIELD_LIMIT = 2000;

function formatJsonLines(value: unknown, indent = 0): string {
  const compact = JSON.stringify(value);
  if (compact === undefined) return "null";
  if (indent > 0 && compact.length <= MAX_LINE) return compact;
  const pad = "  ".repeat(indent);
  const childPad = "  ".repeat(indent + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map((v) => `${childPad}${formatJsonLines(v, indent + 1)}`).join(",\n")}\n${pad}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    if (entries.length === 0) return "{}";
    const lines = entries.map(([k, v]) => `${childPad}${JSON.stringify(k)}: ${formatJsonLines(v, indent + 1)}`);
    return `{\n${lines.join(",\n")}\n${pad}}`;
  }
  return compact;
}

const isLong = (v: unknown): v is string => typeof v === "string" && v.length > FIELD_LIMIT;

/** Tool outputs are often JSON objects whose text sits in one escaped string; shrink those strings and keep the JSON valid. */
export function spill(text: string, blobRef?: string, opts?: SpillOptions): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return elide(text, blobRef, opts);
  }
  if (typeof parsed !== "object" || parsed === null) {
    return elide(typeof parsed === "string" ? parsed : text, blobRef, opts);
  }
  if (Array.isArray(parsed)) return elide(formatJsonLines(parsed), blobRef, { ...opts, fits: undefined });
  const entries = Object.entries(parsed);
  if (!entries.some(([, v]) => isLong(v))) return elide(formatJsonLines(parsed), blobRef, { ...opts, fits: undefined });
  const partial = "truncated" in parsed && parsed.truncated === true;
  const keepNames = new Set(opts?.keep ?? []);
  const render = (limits: Limits, keepWhole: boolean): string =>
    JSON.stringify(
      Object.fromEntries(
        entries.map(([k, v]) => [k, isLong(v) && !(keepWhole && keepNames.has(k)) ? elideTo(v, limits, blobRef, { ...opts, partial }) : v]),
      ),
    );
  if (entries.some(([k, v]) => keepNames.has(k) && isLong(v))) {
    const fits = opts?.fits;
    const whole = render(FULL, true);
    if (!fits || fits(whole)) return whole;
    for (const limits of TIGHTER) {
      const candidate = render(limits, true);
      if (fits(candidate)) return candidate;
    }
  }
  return firstFitting((limits) => render(limits, false), opts?.fits);
}
