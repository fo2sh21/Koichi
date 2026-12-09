import type { FoldCard, FoldEntry } from "./index-build.ts";

function supersedeKey(e: FoldEntry): string | null {
  switch (e.kind) {
    case "read":
      return `read ${e.path}`;
    case "cmd":
      return `cmd ${e.command}`;
    case "todo":
      return "todo";
    case "verifier":
      return "verifier";
    default:
      return null;
  }
}

// A later read, rerun or todo update supersedes the earlier entry; every kept entry still names its own #seq.
export function mergeCards(cards: readonly FoldCard[]): FoldCard {
  const all = cards.flatMap((c) => c.entries);
  const last = new Map<string, number>();
  all.forEach((e, i) => {
    const k = supersedeKey(e);
    if (k !== null) last.set(k, i);
  });
  const entries = all.filter((e, i) => {
    const k = supersedeKey(e);
    return k === null || last.get(k) === i;
  });
  const starts = cards.map((c) => c.checkpointStart).filter((x): x is number => x !== null);
  const ends = cards.map((c) => c.checkpointEnd).filter((x): x is number => x !== null);
  return {
    seqFrom: Math.min(...cards.map((c) => c.seqFrom)),
    seqTo: Math.max(...cards.map((c) => c.seqTo)),
    step: [...cards].reverse().find((c) => c.step !== null)?.step ?? null,
    checkpointStart: starts.length > 0 ? Math.min(...starts) : null,
    checkpointEnd: ends.length > 0 ? Math.max(...ends) : null,
    entries,
  };
}

export interface CardGroup {
  from: number;
  to: number;
  card: FoldCard;
}

export function fitCards(cards: readonly FoldCard[], cap: number, render: (card: FoldCard, id: string) => string): string[] {
  const id = (g: CardGroup) => (g.from === g.to ? `f${g.from}` : `f${g.from}-${g.to}`);
  let groups: CardGroup[] = cards.map((card, i) => ({ from: i + 1, to: i + 1, card }));
  const size = () => groups.reduce((a, g) => a + render(g.card, id(g)).length, 0);
  while (groups.length > 2 && size() > cap) {
    const [a, b, ...rest] = groups as [CardGroup, CardGroup, ...CardGroup[]];
    groups = [{ from: a.from, to: b.to, card: mergeCards([a.card, b.card]) }, ...rest];
  }
  return groups.map((g) => render(g.card, id(g)));
}
