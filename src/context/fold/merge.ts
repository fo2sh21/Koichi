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

// Merging until two groups remain would leave one oversized merged card that historyCards then drops whole, losing the recent cards too.
export function groupId(g: CardGroup): string {
  return g.from === g.to ? `f${g.from}` : `f${g.from}-${g.to}`;
}

export function cardGroups(cards: readonly FoldCard[], cap: number, render: (card: FoldCard, id: string) => string): CardGroup[] {
  let groups: CardGroup[] = cards.map((card, i) => ({ from: i + 1, to: i + 1, card }));
  const len = (gs: readonly CardGroup[]) => gs.reduce((a, g) => a + render(g.card, groupId(g)).length, 0);
  while (groups.length > 2 && len(groups) > cap && len(groups.slice(1)) > cap / 2) {
    const [a, b, ...rest] = groups as [CardGroup, CardGroup, ...CardGroup[]];
    groups = [{ from: a.from, to: b.to, card: mergeCards([a.card, b.card]) }, ...rest];
  }
  return groups;
}

export function fitCards(cards: readonly FoldCard[], cap: number, render: (card: FoldCard, id: string) => string): string[] {
  const id = groupId;
  const groups = cardGroups(cards, cap, render);
  const len = (gs: readonly CardGroup[]) => gs.reduce((a, g) => a + render(g.card, groupId(g)).length, 0);
  const out = groups.map((g) => render(g.card, id(g)));
  const head = groups[0];
  if (head === undefined || head.from === head.to) return out;
  const room = cap - len(groups.slice(1));
  const entries = head.card.entries;
  let drop = 0;
  let text = out[0]!;
  while (text.length > room && drop < entries.length) {
    drop = Math.min(entries.length, drop + Math.max(1, Math.ceil((entries.length - drop) / 8)));
    const note = `(${drop} older entries of ${id(head)} not shown; history_find searches them)`;
    const shown = render({ ...head.card, entries: entries.slice(drop) }, id(head));
    const nl = shown.indexOf("\n");
    text = nl < 0 ? `${shown}\n${note}` : `${shown.slice(0, nl)}\n${note}${shown.slice(nl)}`;
  }
  out[0] = text;
  return out;
}
