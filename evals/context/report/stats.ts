export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function mean(xs: number[]): number | null {
  return xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0) / xs.length;
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

export function passAtK(n: number, c: number, k: number): number | null {
  if (n < k) return null;
  return 1 - choose(n - c, k) / choose(n, k);
}

export interface Interval {
  n: number;
  mean: number;
  lo: number;
  hi: number;
}

export function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function bootstrapMean(diffs: number[], opts: { seed?: number; resamples?: number } = {}): Interval | null {
  if (diffs.length === 0) return null;
  const rand = mulberry32(opts.seed ?? 1);
  const b = opts.resamples ?? 10_000;
  const means = new Array<number>(b);
  for (let i = 0; i < b; i++) {
    let s = 0;
    for (let j = 0; j < diffs.length; j++) s += diffs[Math.floor(rand() * diffs.length)]!;
    means[i] = s / diffs.length;
  }
  means.sort((x, y) => x - y);
  return { n: diffs.length, mean: mean(diffs)!, lo: quantile(means, 0.025), hi: quantile(means, 0.975) };
}
