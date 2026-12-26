import { join } from "node:path";
import { z } from "zod";
import type { SkillCheck, SkillPair } from "./types.ts";
import { capByTime, skillStoreLock, storeFile, type StoreFile, type StoreLock } from "./store-file.ts";

const FILE = "skill-checks.json";
const Hash = z.string().regex(/^[0-9a-f]{64}$/);

export const MAX_SAVED_CHECKS = 2000;
export const MAX_SAVED_PAIRS = 5000;

const Finding = z.strictObject({ kind: z.string(), quote: z.string() });
const Check = z.strictObject({
  hash: Hash,
  outcome: z.enum(["clean", "flagged", "unchecked"]),
  findings: z.array(Finding),
  model: z.string(),
  at: z.string(),
});
const Pair = z.strictObject({
  a: Hash,
  b: Hash,
  sameJob: z.boolean(),
  contradict: z.boolean(),
  why: z.string(),
  model: z.string(),
  at: z.string(),
});

const State = z.strictObject({
  version: z.literal(1),
  checks: z.array(Check),
  pairs: z.array(Pair),
});

type State = z.infer<typeof State>;

function empty(): State {
  return { version: 1, checks: [], pairs: [] };
}

export function skillChecksPath(stateDir: string): string {
  return join(stateDir, FILE);
}

function sameHashes(pair: { a: string; b: string }, lo: string, hi: string): boolean {
  return (pair.a === lo && pair.b === hi) || (pair.a === hi && pair.b === lo);
}

function oriented(pair: SkillPair, lo: string, hi: string): SkillPair {
  return pair.a === lo ? pair : { ...pair, a: lo, b: hi };
}

export class SkillCheckStore {
  private readonly lock: StoreLock;
  private readonly store: StoreFile<State>;

  constructor(stateDir: string, lock: StoreLock = skillStoreLock(stateDir)) {
    this.lock = lock;
    this.store = storeFile(stateDir, FILE, State, empty);
  }

  check(hash: string): SkillCheck | null {
    return this.store.read().checks.find((entry) => entry.hash === hash) ?? null;
  }

  saveCheck(check: SkillCheck): void {
    this.store.update(this.lock, (current) => {
      const index = current.checks.findIndex((entry) => entry.hash === check.hash);
      const existing = index >= 0 ? current.checks[index]! : null;
      if (existing && existing.outcome !== "unchecked" && check.outcome === "unchecked") {
        return current;
      }
      const checks =
        index >= 0
          ? current.checks.map((entry, i) => (i === index ? check : entry))
          : [...current.checks, check];
      return { ...current, checks: capByTime(checks, MAX_SAVED_CHECKS, (c) => c.at, (c) => c.hash) };
    });
  }

  pair(hashA: string, hashB: string): SkillPair | null {
    const lo = hashA <= hashB ? hashA : hashB;
    const hi = hashA <= hashB ? hashB : hashA;
    const found = this.store.read().pairs.find((entry) => sameHashes(entry, lo, hi));
    return found ? oriented(found, lo, hi) : null;
  }

  allPairs(): SkillPair[] {
    return this.store.read().pairs.map((entry) => ({ ...entry }));
  }

  savePair(pair: SkillPair): void {
    const lo = pair.a <= pair.b ? pair.a : pair.b;
    const hi = pair.a <= pair.b ? pair.b : pair.a;
    const nextPair: SkillPair = { ...pair, a: lo, b: hi };
    this.store.update(this.lock, (current) => {
      const index = current.pairs.findIndex((entry) => sameHashes(entry, lo, hi));
      const pairs =
        index >= 0
          ? current.pairs.map((entry, i) => (i === index ? nextPair : entry))
          : [...current.pairs, nextPair];
      return {
        ...current,
        pairs: capByTime(pairs, MAX_SAVED_PAIRS, (p) => p.at, (p) => `${p.a} ${p.b}`),
      };
    });
  }
}
