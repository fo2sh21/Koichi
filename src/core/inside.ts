import { realpathSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";

export const INSIDE_ENV = "KOICHI_INSIDE";

function canonicalDir(input: string): string {
  const abs = resolve(input);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

function sameDir(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function listed(): string[] {
  const raw = process.env[INSIDE_ENV];
  return raw === undefined || raw.length === 0 ? [] : raw.split(delimiter).filter((entry) => entry.length > 0);
}

export function markInside(stateDir: string): void {
  const target = canonicalDir(stateDir);
  const entries = listed();
  if (entries.some((entry) => sameDir(canonicalDir(entry), target))) return;
  process.env[INSIDE_ENV] = [...entries, target].join(delimiter);
}

export function insideReason(stateDir: string): string | null {
  const target = canonicalDir(stateDir);
  for (const entry of listed()) {
    if (sameDir(canonicalDir(entry), target)) {
      return `Koichi is already running inside this state folder: ${target}`;
    }
  }
  return null;
}
