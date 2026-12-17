import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { isSecretPath } from "./path-policy.ts";

const MAX_ENTRIES = 20_000;
const MAX_SUGGESTIONS = 3;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", "target", "vendor"]);

const norm = (s: string): string => s.toLowerCase().replace(/[-_.\s]/g, "");

function distance(a: string, b: string, cap: number): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j]! < rowMin) rowMin = cur[j]!;
    }
    if (rowMin > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

function nameScore(want: string, have: string): number | null {
  if (want === have) return 0;
  const w = norm(want);
  const h = norm(have);
  if (w === h) return 1;
  const stemW = norm(want.replace(/\.[^.]+$/, ""));
  const stemH = norm(have.replace(/\.[^.]+$/, ""));
  if (stemW.length >= 4 && stemW === stemH) return 2;
  const d = distance(w, h, 2);
  if (d <= 2 && w.length >= 5) return 2 + d;
  if (stemW.length >= 5 && (stemH.includes(stemW) || stemW.includes(stemH)) && stemH.length >= 4) return 5;
  return null;
}

function walk(root: string, visit: (abs: string, name: string) => void): void {
  const stack = [root];
  let seen = 0;
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > MAX_ENTRIES) return;
      if (e.isSymbolicLink()) continue;
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith(".") && !SKIP_DIRS.has(e.name)) stack.push(abs);
      } else if (e.isFile()) visit(abs, e.name);
    }
  }
}

/** Existing files under projectRoot whose name is close to the missing path's file name, nearest folder first. */
export function suggestPaths(projectRoot: string, missing: string, stateDir?: string): string[] {
  const want = missing.replaceAll("\\", "/").split("/").filter((s) => s !== "" && s !== ".");
  const base = want.at(-1);
  if (base === undefined) return [];
  const wantDir = want.slice(0, -1).join("/");
  const found: { rel: string; score: number }[] = [];
  walk(projectRoot, (abs, name) => {
    const score = nameScore(base, name);
    if (score === null || isSecretPath(abs, stateDir)) return;
    const rel = relative(projectRoot, abs).replaceAll("\\", "/");
    const dir = dirname(rel) === "." ? "" : dirname(rel);
    found.push({ rel, score: score * 2 + (dir === wantDir ? 0 : 1) });
  });
  return found
    .sort((a, b) => a.score - b.score || a.rel.length - b.rel.length || a.rel.localeCompare(b.rel))
    .slice(0, MAX_SUGGESTIONS)
    .map((f) => f.rel);
}

export function notFoundReason(projectRoot: string, p: string, stateDir?: string): string {
  const near = suggestPaths(projectRoot, p, stateDir);
  return near.length > 0 ? `path not found: ${p}. Did you mean ${near.join(", ")}?` : `path not found: ${p}`;
}
