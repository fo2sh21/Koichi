import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { MAX_AUTHORED_RECORDS, SkillAuthoredStore, skillAuthoredPath } from "../src/skills/authored-store.ts";
import type { StoreLock } from "../src/skills/store-file.ts";
import { at, hash, lock, scratchDirs } from "./skill-store-fixtures.ts";

const dirs: string[] = [];
const { base, newStateDir } = scratchDirs(dirs);
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("skill authored store", () => {
  test("records are tied to both the folder and the hash", () => {
    const dir = newStateDir();
    const folderA = join(base, "skills", "one");
    const folderB = join(base, "skills", "two");
    const a = new SkillAuthoredStore(dir, lock);
    const b = new SkillAuthoredStore(dir, lock);

    expect(a.isAuthored(folderA, hash(1))).toBe(false);
    a.record({ dir: folderA, hash: hash(1), runId: "run-1", at: at(1) });
    expect(b.isAuthored(folderA, hash(1))).toBe(true);
    expect(b.isAuthored(`${folderA}${sep}`, hash(1))).toBe(true);
    expect(b.isAuthored(folderB, hash(1))).toBe(false);
    expect(b.isAuthored(folderA, hash(2))).toBe(false);

    b.record({ dir: `${folderA}${sep}`, hash: hash(1), runId: "run-2", at: at(2) });
    a.record({ dir: folderB, hash: hash(1), runId: "run-3", at: at(3) });
    expect(a.isAuthored(folderA, hash(1))).toBe(true);

    const stored = JSON.parse(readFileSync(skillAuthoredPath(dir), "utf8"));
    expect(stored.records).toEqual([
      { dir: folderA, hash: hash(1), runId: "run-2", at: at(2) },
      { dir: folderB, hash: hash(1), runId: "run-3", at: at(3) },
    ]);
  });

  test("nothing inside the skill folder is read or written", () => {
    const dir = newStateDir();
    const folder = join(base, "skills", "authored");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "SKILL.md"), "original content\n");
    const before = readdirSync(folder);
    const store = new SkillAuthoredStore(dir, lock);

    store.record({ dir: folder, hash: hash(1), runId: "run-1", at: at(1) });
    expect(store.isAuthored(folder, hash(1))).toBe(true);
    expect(store.isAuthored(folder, hash(2))).toBe(false);
    expect(store.isAuthored(join(base, "skills", "copied"), hash(1))).toBe(false);
    expect(readdirSync(folder)).toEqual(before);
    expect(readFileSync(join(folder, "SKILL.md"), "utf8")).toBe("original content\n");
  });

  test("records run through the lock given to the store", () => {
    const dir = newStateDir();
    let calls = 0;
    const counting: StoreLock = (fn) => {
      calls += 1;
      return fn();
    };
    const store = new SkillAuthoredStore(dir, counting);
    store.record({ dir: join(base, "lock-folder"), hash: hash(1), runId: "run-1", at: at(1) });
    expect(calls).toBe(1);
  });

  test("keeps at most 2000 records and drops the oldest by time", () => {
    const dir = newStateDir();
    const path = skillAuthoredPath(dir);
    const seedRoot = join(base, "seed");
    const records = Array.from({ length: MAX_AUTHORED_RECORDS }, (_, i) => {
      const n = MAX_AUTHORED_RECORDS - 1 - i;
      return { dir: join(seedRoot, `s${n}`), hash: hash(1000 + n), runId: `run-${n}`, at: at(n) };
    });
    writeFileSync(path, JSON.stringify({ version: 1, records }));
    const store = new SkillAuthoredStore(dir, lock);

    const added = join(seedRoot, "new");
    store.record({ dir: added, hash: hash(9), runId: "run-new", at: at(5000) });
    expect(store.isAuthored(join(seedRoot, "s0"), hash(1000))).toBe(false);
    expect(store.isAuthored(join(seedRoot, "s1"), hash(1001))).toBe(true);
    const last = MAX_AUTHORED_RECORDS - 1;
    expect(store.isAuthored(join(seedRoot, `s${last}`), hash(1000 + last))).toBe(true);
    expect(store.isAuthored(added, hash(9))).toBe(true);

    const stored = JSON.parse(readFileSync(path, "utf8"));
    expect(stored.records).toHaveLength(MAX_AUTHORED_RECORDS);
    expect(stored.records.some((r: { at: string }) => r.at === at(0))).toBe(false);
  });

  test("folders named after prototype members are ordinary folders", () => {
    const dir = newStateDir();
    const store = new SkillAuthoredStore(dir, lock);
    const odd = (name: string) => join(base, "odd", name);

    for (const name of ["__proto__", "constructor"]) {
      expect(store.isAuthored(odd(name), hash(1))).toBe(false);
    }
    store.record({ dir: odd("__proto__"), hash: hash(1), runId: "run-1", at: at(1) });
    expect(store.isAuthored(odd("__proto__"), hash(1))).toBe(true);
    expect(store.isAuthored(odd("constructor"), hash(1))).toBe(false);
    expect(store.isAuthored(odd("toString"), hash(1))).toBe(false);
    expect(store.isAuthored(odd("__proto__"), hash(2))).toBe(false);
  });

  test("a damaged authored file is reported and left alone", () => {
    const dir = newStateDir();
    const path = skillAuthoredPath(dir);
    const folder = join(base, "skills", "one");
    const store = new SkillAuthoredStore(dir, lock);
    const damaged = [
      "null",
      "{",
      JSON.stringify({ version: 1, records: [{ dir: folder, hash: "not-a-hash", runId: "r", at: at(1) }] }),
      JSON.stringify({ version: 1, records: [{ dir: "", hash: hash(1), runId: "r", at: at(1) }] }),
      JSON.stringify({
        version: 1,
        records: [{ dir: folder, hash: hash(1), runId: "r", at: at(1), extra: 1 }],
      }),
    ];

    for (const text of damaged) {
      writeFileSync(path, text);
      expect(() => store.isAuthored(folder, hash(1))).toThrow(path);
      expect(() => store.record({ dir: folder, hash: hash(1), runId: "r", at: at(1) })).toThrow(path);
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  });
});
