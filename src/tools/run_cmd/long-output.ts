import { diagnosticRank } from "../../context/diagnostic-lines.ts";

const EDGE_BYTES = 400_000;
const FAILURE_BYTES = 70_000;
const HINT_BYTES = 20_000;
const LINES_AFTER = 5;
const MAX_LINE = 2_000;

/** Size once stored: results are kept as JSON, where escapes can make text several times longer. */
export function storedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text), "utf8") - 2;
}

function longestFit(text: string, budget: number, cut: (n: number) => string): string {
  if (storedBytes(text) <= budget) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (storedBytes(cut(mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return cut(lo);
}

const startOf = (text: string, budget: number): string => longestFit(text, budget, (n) => text.slice(0, n));
const endOf = (text: string, budget: number): string => longestFit(text, budget, (n) => text.slice(text.length - n));

interface KeptLine {
  start: number;
  end: number;
  text: string;
}

/** Feed it scrubbed text only: it cuts anywhere. */
export class LongOutput {
  private head = "";
  private headFull = false;
  private readonly tail: { text: string; bytes: number }[] = [];
  private tailBytes = 0;
  private length = 0;
  private line = "";
  private lineStart = 0;
  private sawNewline = false;
  private after = 0;
  private readonly room = { 1: HINT_BYTES, 2: FAILURE_BYTES };
  private readonly seen = new Set<string>();
  private readonly kept: KeptLine[] = [];

  push(text: string): void {
    if (text.length === 0) return;
    if (!this.headFull) {
      const joined = this.head + text;
      this.head = startOf(joined, EDGE_BYTES);
      this.headFull = this.head.length < joined.length;
    }
    const bytes = storedBytes(text);
    this.tail.push({ text, bytes });
    this.tailBytes += bytes;
    while (this.tailBytes - this.tail[0]!.bytes >= EDGE_BYTES) this.tailBytes -= this.tail.shift()!.bytes;
    this.scanLines(text);
    this.length += text.length;
  }

  private scanLines(text: string): void {
    let from = 0;
    for (const m of text.matchAll(/[\r\n]/g)) {
      this.extendLine(text.slice(from, m.index));
      this.endLine(this.length + m.index);
      if (m[0] === "\n") this.sawNewline = true;
      from = m.index + 1;
      this.lineStart = this.length + from;
    }
    this.extendLine(text.slice(from));
  }

  private extendLine(part: string): void {
    if (this.line.length < MAX_LINE) this.line += part.slice(0, MAX_LINE - this.line.length);
  }

  private endLine(end: number): void {
    const text = this.line;
    this.line = "";
    if (text.length === 0 || end <= this.head.length) return;
    const rank = diagnosticRank(text);
    const isNew = rank > 0 && !this.seen.has(text);
    if (!isNew && this.after === 0) return;
    const pool = isNew ? (rank as 1 | 2) : 2;
    const bytes = storedBytes(text) + 2;
    if (bytes > this.room[pool]) {
      this.after = 0;
      return;
    }
    this.room[pool] -= bytes;
    if (isNew) this.seen.add(text);
    this.after = isNew && rank === 2 ? LINES_AFTER : Math.max(0, this.after - 1);
    this.kept.push({ start: this.lineStart, end, text });
  }

  finish(totalBytes: number): string {
    this.endLine(this.length);
    const recent = this.tail.map((t) => t.text).join("");
    const pastHead = recent.slice(Math.max(0, recent.length - (this.length - this.head.length)));
    const tail = endOf(pastHead, EDGE_BYTES);
    const tailStart = this.length - tail.length;
    if (tailStart <= this.head.length) return this.head + tail;
    const lines = this.kept.filter((k) => k.start < tailStart && k.end > this.head.length).map((k) => k.text);
    const note = `[output was ${(totalBytes / 1_000_000).toFixed(1)} MB; only the start, the end and ${lines.length} lines around errors or warnings in between were kept]`;
    const parts = [this.head, `[… ${tailStart - this.head.length} chars not kept …]`, ...lines];
    if (lines.length > 0) parts.push("[… end of the lines kept from the middle …]");
    return [...parts, tail, note].join(this.sawNewline ? "\n" : " ");
  }
}
