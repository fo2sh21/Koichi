export interface SeenSpan {
  hash: string;
  from: number;
  to: number;
}

export type SeenReads = Map<string, SeenSpan[]>;

export function seenCovers(seen: ReadonlyMap<string, readonly SeenSpan[]>, abs: string, hash: string, from: number, to: number): boolean {
  const spans = (seen.get(abs) ?? []).filter((s) => s.hash === hash).sort((a, b) => a.from - b.from);
  let next = from;
  for (const s of spans) {
    if (s.from > next) break;
    if (s.to >= next) next = s.to + 1;
    if (next > to) return true;
  }
  return false;
}

export function rememberSeen(seen: SeenReads, abs: string, hash: string, from: number, to: number): void {
  const spans = (seen.get(abs) ?? []).filter((s) => s.hash === hash);
  spans.push({ hash, from, to });
  seen.set(abs, spans);
}

export function seenSpanOf(output: unknown): { from: number; to: number } | null {
  if (typeof output !== "object" || output === null) return null;
  const o = output as { lines?: unknown; content?: unknown; truncated?: unknown; outline?: unknown; unchanged?: unknown };
  if (o.truncated === true || o.outline === true || o.unchanged === true || typeof o.content !== "string") return null;
  if (typeof o.lines === "string") {
    const m = /^(\d+)-(\d+) of \d+$/.exec(o.lines);
    return m ? { from: Number(m[1]), to: Number(m[2]) } : null;
  }
  return { from: 1, to: Math.max(1, o.content.split("\n").length) };
}
