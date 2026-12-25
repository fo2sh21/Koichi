import { realpathSync } from "node:fs";

type PathMemo = { real: Map<string, string>; canonical: Map<string, string> };

let active: PathMemo | undefined;

// Files and links can change between calls, so the memo must never outlive one synchronous decision.
export function withPathMemo<T>(decide: () => T): T {
  if (active) return decide();
  active = { real: new Map(), canonical: new Map() };
  try {
    return decide();
  } finally {
    active = undefined;
  }
}

export function canonicalPathMemo(): Map<string, string> | undefined {
  return active?.canonical;
}

export function realpath(p: string): string {
  const known = active?.real.get(p);
  if (known !== undefined) return known;
  const real = realpathSync.native(p);
  if (active) {
    active.real.set(p, real);
    active.real.set(real, real);
  }
  return real;
}
