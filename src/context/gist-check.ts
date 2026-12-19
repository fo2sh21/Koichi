import type { TranscriptItem } from "../core/transcript.ts";
import { attachFacts, deriveProbes, factBullets, probeNote, runProbes, type ProbeName, type ProbeResult, type ResolveItem } from "./probe-gate.ts";
import { sourceCheck, type DroppedClaim, type SourcePool } from "./source-check.ts";
import { SummaryFailed } from "./summary.ts";

export interface GistRecord {
  seqFrom: number;
  seqTo: number;
  checks: ("source" | "probe")[];
  dropped: (DroppedClaim & { pass: 1 | 2 })[];
  probes: ProbeResult[];
  resummarized: boolean;
  attached: number;
  retryLost?: string[];
  retryAdded?: string[];
}

export interface GistCheckInput {
  items: readonly TranscriptItem[];
  previous?: string;
  span: { seqFrom: number; seqTo: number };
  pool: SourcePool;
  resolve?: ResolveItem;
  write: (items: readonly TranscriptItem[], previous?: string) => Promise<string>;
}

export function digitTokens(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/[^A-Za-z0-9_.-]+/)) {
    const token = raw.replace(/^[.-]+|[.-]+$/g, "");
    if (token.length < 2 || !/\d/.test(token)) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(token);
  }
  return out;
}

function plainDigitText(text: string): string {
  return text.replace(/(\d)[,_](?=\d)/g, "$1");
}

function digitParts(token: string): string[] {
  return token
    .toLowerCase()
    .split(/[-_]+/)
    .map((s) => s.replace(/^[.]+|[.]+$/g, ""))
    .filter(Boolean);
}

function tokenIndex(text: string): { exact: Set<string>; words: Set<string> } {
  const plain = plainDigitText(text);
  const exact = new Set(digitTokens(plain).map((t) => t.toLowerCase()));
  const words = new Set<string>();
  for (const raw of plain.toLowerCase().split(/[^a-z0-9_.-]+/)) {
    const token = raw.replace(/^[.-]+|[.-]+$/g, "");
    if (token === "") continue;
    words.add(token);
    const segs = digitParts(token);
    if (segs.length > 1 && segs.filter((s) => /\d/.test(s)).length <= 1) {
      for (const s of segs) words.add(s);
    }
  }
  return { exact, words };
}

function hasWord(words: Set<string>, word: string): boolean {
  if (words.has(word)) return true;
  if (words.has(`${word}s`) || words.has(`${word}es`)) return true;
  return word.endsWith("s") && word.length > 2 && words.has(word.slice(0, -1));
}

function hasDigitToken(token: string, index: { exact: Set<string>; words: Set<string> }): boolean {
  const key = token.toLowerCase();
  if (index.exact.has(key) || index.words.has(key)) return true;
  const segs = digitParts(key);
  if (segs.length <= 1 || segs.filter((s) => /\d/.test(s)).length !== 1) return false;
  return segs.every((s) => (/\d/.test(s) ? index.words.has(s) : hasWord(index.words, s)));
}

const RETRY_PROBES = new Set<ProbeName>(["file", "failing_command", "first_error", "value"]);

export async function checkedGist(input: GistCheckInput): Promise<{ text: string; record: GistRecord }> {
  const probes = deriveProbes(input.items, input.resolve);
  const first = sourceCheck(await input.write(input.items, input.previous), input.pool);
  let dropped: GistRecord["dropped"] = first.dropped.map((d) => ({ ...d, pass: 1 as const }));
  let text = first.text;
  let results = runProbes(text, probes);
  let resummarized = false;
  let retryLost: string[] | undefined;
  let retryAdded: string[] | undefined;
  let missing = results.filter((r) => !r.found);
  if (missing.some((r) => RETRY_PROBES.has(r.name))) {
    let retry: string | null = null;
    try {
      retry = await input.write([...input.items, { kind: "note", text: probeNote(missing) }], input.previous);
    } catch (e) {
      if (!(e instanceof SummaryFailed)) throw e;
    }
    if (retry !== null) {
      const second = sourceCheck(retry, input.pool);
      dropped = [...dropped, ...second.dropped.map((d) => ({ ...d, pass: 2 as const }))];
      const retryIndex = tokenIndex(second.text);
      const lost = digitTokens(plainDigitText(text)).filter((t) => !hasDigitToken(t, retryIndex)).slice(0, 20);
      const firstIndex = tokenIndex(text);
      const poolIndex = tokenIndex(input.pool.text);
      const invented = digitTokens(plainDigitText(second.text))
        .filter((t) => !hasDigitToken(t, firstIndex) && !hasDigitToken(t, poolIndex))
        .slice(0, 20);
      if (lost.length === 0 && invented.length === 0) {
        resummarized = true;
        text = second.text;
        results = runProbes(text, probes);
        missing = results.filter((r) => !r.found);
      } else if (lost.length > 0) {
        retryLost = lost;
      } else {
        retryAdded = invented;
      }
    }
  }
  const bullets = factBullets(missing);
  return {
    text: attachFacts(text, bullets),
    record: { ...input.span, checks: ["source", "probe"], dropped, probes: results, resummarized, attached: bullets.length, ...(retryLost !== undefined ? { retryLost } : {}), ...(retryAdded !== undefined ? { retryAdded } : {}) },
  };
}
