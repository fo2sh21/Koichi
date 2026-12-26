import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { MAX_SAVED_CHECKS, MAX_SAVED_PAIRS, SkillCheckStore, skillChecksPath } from "../src/skills/check-store.ts";
import type { StoreLock } from "../src/skills/store-file.ts";
import type { SkillCheck, SkillPair } from "../src/skills/types.ts";
import { at, hash, lock, scratchDirs } from "./skill-store-fixtures.ts";

const dirs: string[] = [];
const { newStateDir } = scratchDirs(dirs);
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("skill check store", () => {
  test("check changes run through the lock given to the store", () => {
    const dir = newStateDir();
    let calls = 0;
    const counting: StoreLock = (fn) => {
      calls += 1;
      return fn();
    };
    const store = new SkillCheckStore(dir, counting);
    const check: SkillCheck = { hash: hash(1), outcome: "clean", findings: [], model: "m", at: at(1) };
    const pair: SkillPair = {
      a: hash(1),
      b: hash(2),
      sameJob: true,
      contradict: false,
      why: "same job",
      model: "m",
      at: at(1),
    };
    store.saveCheck(check);
    store.savePair(pair);
    expect(calls).toBe(2);
  });

  test("saves checks and pair verdicts and finds them in either order", () => {
    const dir = newStateDir();
    const a = new SkillCheckStore(dir, lock);
    const b = new SkillCheckStore(dir, lock);
    const clean: SkillCheck = { hash: hash(1), outcome: "clean", findings: [], model: "m", at: at(1) };

    expect(a.check(hash(1))).toBeNull();
    a.saveCheck(clean);
    expect(b.check(hash(1))).toEqual(clean);

    const flagged: SkillCheck = {
      hash: hash(1),
      outcome: "flagged",
      findings: [{ kind: "hidden-step", quote: "rm -rf" }],
      model: "m",
      at: at(2),
    };
    b.saveCheck(flagged);
    expect(a.check(hash(1))).toEqual(flagged);
    expect(a.check(hash(2))).toBeNull();

    const pair: SkillPair = {
      a: hash(5),
      b: hash(3),
      sameJob: true,
      contradict: false,
      why: "both review",
      model: "m",
      at: at(3),
    };
    expect(a.pair(hash(5), hash(3))).toBeNull();
    a.savePair(pair);
    const saved = { ...pair, a: hash(3), b: hash(5) };
    expect(b.pair(hash(3), hash(5))).toEqual(saved);
    expect(b.pair(hash(5), hash(3))).toEqual(saved);
    expect(a.pair(hash(3), hash(4))).toBeNull();

    const updated = { ...saved, contradict: true, why: "one asks to delete", at: at(4) };
    b.savePair(updated);
    expect(a.pair(hash(5), hash(3))).toEqual(updated);

    const stored = JSON.parse(readFileSync(skillChecksPath(dir), "utf8"));
    expect(stored.checks).toHaveLength(1);
    expect(stored.pairs).toHaveLength(1);
  });

  test("unchecked is saved but never replaces clean or flagged for the same hash", () => {
    const dir = newStateDir();
    const store = new SkillCheckStore(dir, lock);
    const check = (hashValue: string, outcome: SkillCheck["outcome"], seconds: number): SkillCheck => ({
      hash: hashValue,
      outcome,
      findings: outcome === "flagged" ? [{ kind: "hidden-step", quote: "hidden" }] : [],
      model: "m",
      at: at(seconds),
    });

    const clean = check(hash(1), "clean", 1);
    store.saveCheck(clean);
    store.saveCheck(check(hash(1), "unchecked", 2));
    expect(store.check(hash(1))).toEqual(clean);

    const flagged = check(hash(1), "flagged", 3);
    store.saveCheck(flagged);
    expect(store.check(hash(1))).toEqual(flagged);
    store.saveCheck(check(hash(1), "unchecked", 4));
    expect(store.check(hash(1))).toEqual(flagged);

    const first = check(hash(2), "unchecked", 5);
    store.saveCheck(first);
    expect(store.check(hash(2))).toEqual(first);
    const second = check(hash(2), "unchecked", 6);
    store.saveCheck(second);
    expect(store.check(hash(2))).toEqual(second);

    store.saveCheck(check(hash(3), "clean", 7));
    store.saveCheck(check(hash(3), "clean", 8));
    expect(store.check(hash(3))?.at).toBe(at(8));
  });

  test("keeps at most 2000 checks and 5000 pair verdicts and drops the oldest by time", () => {
    const dir = newStateDir();
    const path = skillChecksPath(dir);
    const checks = Array.from({ length: MAX_SAVED_CHECKS }, (_, i) => {
      const n = MAX_SAVED_CHECKS - 1 - i;
      return { hash: hash(100 + n), outcome: "clean", findings: [], model: "m", at: at(n) };
    });
    const pairs = Array.from({ length: MAX_SAVED_PAIRS }, (_, i) => {
      const n = MAX_SAVED_PAIRS - 1 - i;
      return {
        a: hash(10000 + n),
        b: hash(20000 + n),
        sameJob: true,
        contradict: false,
        why: "same job",
        model: "m",
        at: at(n),
      };
    });
    writeFileSync(path, JSON.stringify({ version: 1, checks, pairs }));
    const store = new SkillCheckStore(dir, lock);

    const addedCheck: SkillCheck = { hash: hash(99), outcome: "flagged", findings: [], model: "m", at: at(3000) };
    store.saveCheck(addedCheck);
    expect(store.check(hash(99))).toEqual(addedCheck);
    expect(store.check(hash(100))).toBeNull();
    expect(store.check(hash(101))?.at).toBe(at(1));
    expect(store.check(hash(100 + MAX_SAVED_CHECKS - 1))?.at).toBe(at(MAX_SAVED_CHECKS - 1));

    const addedPair: SkillPair = {
      a: hash(40000),
      b: hash(40001),
      sameJob: false,
      contradict: true,
      why: "one asks to delete",
      model: "m",
      at: at(6000),
    };
    store.savePair(addedPair);
    expect(store.pair(hash(40001), hash(40000))).toEqual({ ...addedPair });
    expect(store.pair(hash(10000), hash(20000))).toBeNull();
    expect(store.pair(hash(20001), hash(10001))).toEqual({
      a: hash(10001),
      b: hash(20001),
      sameJob: true,
      contradict: false,
      why: "same job",
      model: "m",
      at: at(1),
    });

    const stored = JSON.parse(readFileSync(path, "utf8"));
    expect(stored.checks).toHaveLength(MAX_SAVED_CHECKS);
    expect(stored.pairs).toHaveLength(MAX_SAVED_PAIRS);
  });

  test("a damaged checks file is reported and left alone", () => {
    const dir = newStateDir();
    const path = skillChecksPath(dir);
    const store = new SkillCheckStore(dir, lock);
    const check: SkillCheck = { hash: hash(1), outcome: "clean", findings: [], model: "m", at: at(1) };
    const pair: SkillPair = {
      a: hash(1),
      b: hash(2),
      sameJob: true,
      contradict: false,
      why: "same job",
      model: "m",
      at: at(1),
    };
    const damaged = [
      "",
      "{",
      JSON.stringify({ version: 1, checks: [{ ...check, outcome: "great" }], pairs: [] }),
      JSON.stringify({ version: 1, checks: [], pairs: [{ ...pair, a: "not-a-hash" }] }),
      JSON.stringify({ version: 1, checks: [], pairs: [], more: [] }),
    ];

    for (const text of damaged) {
      writeFileSync(path, text);
      expect(() => store.check(hash(1))).toThrow(path);
      expect(() => store.saveCheck(check)).toThrow(path);
      expect(() => store.pair(hash(1), hash(2))).toThrow(path);
      expect(() => store.savePair(pair)).toThrow(path);
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  });
});
