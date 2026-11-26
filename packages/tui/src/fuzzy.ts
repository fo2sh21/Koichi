export interface Ranked {
  name: string;
}

export function fuzzyScore(query: string, target: string): number | null {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (q.length === 0) return 0;
  if (t.startsWith(q)) return 300 + q.length;
  let ti = 0;
  let wordHits = 0;
  let first = -1;
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi]!;
    let found = -1;
    for (let k = ti; k < t.length; k++) {
      if (t[k] === ch) {
        found = k;
        break;
      }
    }
    if (found === -1) return null;
    if (first === -1) first = found;
    if (found === 0 || /[\s_\/\-:.]/.test(t[found - 1]!)) wordHits++;
    ti = found + 1;
  }
  const gaps = Math.min(ti - first - q.length, 50);
  if (wordHits === q.length && q.length > 1) return 200 + q.length;
  if (wordHits > 0) return 100 + wordHits * 10 + q.length - gaps;
  return 50 + q.length - gaps;
}

export function fuzzyRank<T extends Ranked>(query: string, items: T[]): T[] {
  const q = query.toLowerCase();
  const scored: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    const score = fuzzyScore(q, item.name.toLowerCase());
    if (score !== null) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.item.name < b.item.name ? -1 : 1));
  return scored.map((s) => s.item);
}
