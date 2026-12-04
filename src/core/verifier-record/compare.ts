import { readObject } from "../store/packs.ts";
import type { TestSuiteFingerprint } from "./fingerprint.ts";

export interface SuiteModified {
  deletedFiles: string[];
  countDrop: { from: number; to: number } | null;
  removedAssertions: { path: string; lines: number }[];
}

export interface SuiteComparison extends SuiteModified {
  changedFiles: string[];
}

const ASSERTION = /\b(expect|assert\w*|should|t\.(Error|Fatal)\w*)\b/;

function assertionLines(stateDir: string | undefined, hash: string): string[] {
  try {
    return readObject(stateDir, hash)
      .data.toString("utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => ASSERTION.test(l));
  } catch {
    return [];
  }
}

function missingCount(base: string[], now: string[]): number {
  const left = new Map<string, number>();
  for (const l of now) left.set(l, (left.get(l) ?? 0) + 1);
  let missing = 0;
  for (const l of base) {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    else missing++;
  }
  return missing;
}

export function compareTestSuites(
  stateDir: string | undefined,
  base: TestSuiteFingerprint,
  now: TestSuiteFingerprint,
  opts: { touchedPaths: ReadonlySet<string>; prevCount?: number; count?: number },
): SuiteComparison {
  const nowByPath = new Map(now.files.map((f) => [f.path, f.hash] as const));
  const baseByPath = new Map(base.files.map((f) => [f.path, f.hash] as const));
  const deletedFiles: string[] = [];
  const changedFiles: string[] = [];
  const removedAssertions: { path: string; lines: number }[] = [];
  for (const f of base.files) {
    const h = nowByPath.get(f.path);
    if (h === undefined) {
      deletedFiles.push(f.path);
      changedFiles.push(f.path);
      continue;
    }
    if (h === f.hash) continue;
    changedFiles.push(f.path);
    if (!opts.touchedPaths.has(f.path)) continue;
    const lines = missingCount(assertionLines(stateDir, f.hash), assertionLines(stateDir, h));
    if (lines > 0) removedAssertions.push({ path: f.path, lines });
  }
  for (const f of now.files) if (!baseByPath.has(f.path)) changedFiles.push(f.path);
  const countDrop =
    opts.prevCount !== undefined && opts.count !== undefined && opts.count < opts.prevCount
      ? { from: opts.prevCount, to: opts.count }
      : null;
  return { deletedFiles, changedFiles: changedFiles.sort(), removedAssertions, countDrop };
}

export function isModified(c: SuiteModified): boolean {
  return c.deletedFiles.length > 0 || c.countDrop !== null || c.removedAssertions.length > 0;
}
