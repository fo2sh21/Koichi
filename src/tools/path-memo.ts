import { realpathSync } from "node:fs";
import { dirname } from "node:path";

type PathMemo = { real: Map<string, string>; failed: Map<string, unknown>; canonical: Map<string, string> };

let active: PathMemo | undefined;

// Files and links can change between calls, so the memo must never outlive one synchronous decision.
export function withPathMemo<T>(decide: () => T): T {
  if (active) return decide();
  active = { real: new Map(), failed: new Map(), canonical: new Map() };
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
  if (active?.failed.has(p)) throw active.failed.get(p);
  let real: string;
  try {
    real = realpathSync.native(p);
  } catch (e) {
    active?.failed.set(p, e);
    throw e;
  }
  if (active) {
    active.real.set(p, real);
    // Every folder above a canonical path is canonical too.
    for (let cur = real; !active.real.has(cur) || cur === p; cur = dirname(cur)) {
      active.real.set(cur, cur);
      if (dirname(cur) === cur) break;
    }
  }
  return real;
}
