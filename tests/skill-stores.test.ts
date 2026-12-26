import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { z } from "zod";
import { NotAPersonError } from "../src/outside/approvals.ts";
import { SkillSettingsStore, skillSettingsPath } from "../src/skills/settings-store.ts";
import { storeFile, type StoreLock } from "../src/skills/store-file.ts";
import {
  hash,
  helperAgent,
  lock,
  person,
  projectKey,
  scratchDirs,
  userKey,
  userVersion,
  viewer,
} from "./skill-store-fixtures.ts";

const dirs: string[] = [];
const { base, newStateDir } = scratchDirs(dirs);
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("JSON store file", () => {
  const miniSchema = z.strictObject({ version: z.literal(1), values: z.array(z.number()) });
  type Mini = z.infer<typeof miniSchema>;
  const emptyMini = (): Mini => ({ version: 1, values: [] });

  test("a missing file is an empty store and a damaged file keeps its bytes", () => {
    const dir = newStateDir();
    const file = "mini.json";
    const path = join(dir, file);
    const store = storeFile(dir, file, miniSchema, emptyMini);

    expect(store.read()).toEqual(emptyMini());
    expect(existsSync(path)).toBe(false);

    const saved = store.update(lock, (current) => ({ ...current, values: [1] }));
    expect(saved).toEqual({ version: 1, values: [1] });
    expect(store.read()).toEqual({ version: 1, values: [1] });

    writeFileSync(path, "{");
    expect(() => store.read()).toThrow(path);
    expect(() => store.update(lock, (current) => ({ ...current, values: [2] }))).toThrow(path);
    expect(readFileSync(path, "utf8")).toBe("{");
  });

  test("a change is checked before the file is written", () => {
    const dir = newStateDir();
    const path = join(dir, "mini.json");
    const store = storeFile(dir, "mini.json", miniSchema, emptyMini);
    store.update(lock, (current) => ({ ...current, values: [1] }));
    const before = readFileSync(path, "utf8");

    expect(() =>
      store.update(lock, (current) => ({ ...current, values: ["bad" as unknown as number] })),
    ).toThrow(path);
    expect(readFileSync(path, "utf8")).toBe(before);
    expect(store.read()).toEqual({ version: 1, values: [1] });
  });

  test.if(process.platform !== "win32")("a new store file is private to the user", () => {
    const dir = newStateDir();
    const path = join(dir, "mini.json");
    const store = storeFile(dir, "mini.json", miniSchema, emptyMini);
    store.update(lock, (current) => ({ ...current, values: [1] }));
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("the whole read, change and write happens inside the lock", () => {
    const dir = newStateDir();
    const path = join(dir, "locked.json");
    const store = storeFile(dir, "locked.json", miniSchema, emptyMini);
    const events: string[] = [];
    let held = 0;
    const locked: StoreLock = (fn) => {
      held += 1;
      events.push("lock-in");
      try {
        // Another process commits right before this turn gets the lock.
        writeFileSync(path, JSON.stringify({ version: 1, values: [7] }));
        const result = fn();
        const saved = JSON.parse(readFileSync(path, "utf8")) as Mini;
        events.push(`lock-out:${saved.values.join(",")}`);
        return result;
      } finally {
        held -= 1;
      }
    };

    const result = store.update(locked, (current) => {
      events.push(`change:${current.values.join(",")}:held=${held}`);
      return { ...current, values: [...current.values, 8] };
    });

    expect(result).toEqual({ version: 1, values: [7, 8] });
    expect(events).toEqual(["lock-in", "change:7:held=1", "lock-out:7,8"]);
    expect(held).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 1, values: [7, 8] });
  });
});

describe("skill settings store", () => {
  test("remembers each skill's setting and changes only the fields given", () => {
    const dir = newStateDir();
    const a = new SkillSettingsStore(dir, lock);
    const b = new SkillSettingsStore(dir, lock);
    const key = userKey("review");

    expect(a.get(key)).toBeNull();
    expect(a.set(key, { use: "manual", pinned: true, acceptedHash: hash(7) }, person)).toEqual({
      use: "manual",
      pinned: true,
      acceptedHash: hash(7),
    });
    expect(b.get(key)).toEqual({ use: "manual", pinned: true, acceptedHash: hash(7) });

    b.set(key, { pinned: false }, person);
    expect(a.get(key)).toEqual({ use: "manual", pinned: false, acceptedHash: hash(7) });

    a.set(key, { acceptedHash: undefined }, person);
    expect(b.get(key)).toEqual({ use: "manual", pinned: false });

    b.set(key, { pinned: undefined, use: "off" }, person);
    expect(a.get(key)).toEqual({ use: "off" });
    expect(b.get(userKey("other"))).toBeNull();
  });

  test("project skills are told apart by their folder", () => {
    const dir = newStateDir();
    const store = new SkillSettingsStore(dir, lock);
    const folderA = join(base, "projects", "alpha");
    const folderB = join(base, "projects", "beta");

    store.set(projectKey(folderA, "review"), { use: "manual" }, person);
    store.set(projectKey(folderB, "review"), { use: "off" }, person);
    store.set(userKey("review"), { pinned: true }, person);

    expect(store.get(projectKey(`${folderA}${sep}`, "review"))).toEqual({ use: "manual" });
    expect(store.get(projectKey(folderB, "review"))).toEqual({ use: "off" });
    expect(store.get(userKey("review"))).toEqual({ pinned: true });
    expect(store.list()).toEqual([
      { key: projectKey(folderA, "review"), setting: { use: "manual" } },
      { key: projectKey(folderB, "review"), setting: { use: "off" } },
      { key: userKey("review"), setting: { pinned: true } },
    ]);
  });

  test.if(process.platform === "win32")("a project folder spelled in another case is the same folder", () => {
    const dir = newStateDir();
    const store = new SkillSettingsStore(dir, lock);
    const folder = join(base, "Projects", "Alpha");
    store.set(projectKey(folder, "review"), { use: "off" }, person);
    expect(store.get(projectKey(folder.toUpperCase(), "review"))).toEqual({ use: "off" });
    store.set(projectKey(folder.toLowerCase(), "review"), { pinned: true }, person);
    expect(store.list()).toHaveLength(1);
  });

  test("only a person with admin access can change settings or choose", () => {
    const dir = newStateDir();
    const path = skillSettingsPath(dir);
    const store = new SkillSettingsStore(dir, lock);
    const a = userVersion("alpha", hash(1));
    const b = userVersion("beta", hash(2));

    for (const by of [helperAgent, viewer]) {
      expect(() => store.set(userKey("alpha"), { use: "manual" }, by)).toThrow(NotAPersonError);
      expect(() => store.choose(a, b, a, by)).toThrow(NotAPersonError);
    }
    expect(existsSync(path)).toBe(false);

    store.set(userKey("alpha"), { use: "manual" }, person);
    const before = readFileSync(path, "utf8");
    expect(() => store.set(userKey("alpha"), { use: "off" }, helperAgent)).toThrow(NotAPersonError);
    expect(() => store.set(userKey("alpha"), { use: "off" }, viewer)).toThrow(NotAPersonError);
    expect(() => store.choose(a, b, b, helperAgent)).toThrow(NotAPersonError);
    expect(() => store.choose(a, b, b, viewer)).toThrow(NotAPersonError);
    expect(store.chosen(a, b)).toBeNull();
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("a choice picks one winner and is forgotten when either skill's content changes", () => {
    const dir = newStateDir();
    const store = new SkillSettingsStore(dir, lock);
    const other = new SkillSettingsStore(dir, lock);
    const a = userVersion("alpha", hash(1));
    const b = userVersion("beta", hash(2));
    const c = userVersion("gamma", hash(3));

    expect(store.chosen(a, b)).toBeNull();
    store.choose(a, b, b, person);
    expect(store.chosen(a, b)).toEqual(b);
    expect(other.chosen(b, a)).toEqual(b);

    other.choose(b, a, b, person);
    expect(store.chosen(a, b)).toEqual(b);

    store.choose(a, c, c, person);
    expect(store.chosen(c, a)).toEqual(c);
    expect(store.chosen(a, b)).toEqual(b);

    const changedA = { ...a, hash: hash(11) };
    expect(store.chosen(changedA, b)).toBeNull();
    expect(store.chosen(changedA, { ...b, hash: hash(12) })).toBeNull();
    store.choose(changedA, b, changedA, person);
    expect(other.chosen(changedA, b)).toEqual(changedA);
    expect(store.chosen(a, b)).toBeNull();
    expect(store.chosen({ ...changedA, hash: hash(13) }, b)).toBeNull();
    store.choose(a, b, a, person);
    expect(store.chosen(a, b)).toEqual(a);
    expect(store.chosen(changedA, b)).toBeNull();
  });

  test("a choice needs two different skills and the winner must be one of them", () => {
    const dir = newStateDir();
    const store = new SkillSettingsStore(dir, lock);
    const a = userVersion("alpha", hash(1));
    const b = userVersion("beta", hash(2));
    const c = userVersion("gamma", hash(3));

    expect(() => store.choose(a, { ...a }, a, person)).toThrow(/two different skills/);
    expect(() => store.choose(a, b, c, person)).toThrow(/not one of the two/);
    expect(() => store.set(projectKey("", "alpha"), { use: "off" }, person)).toThrow(/project folder/);
    expect(existsSync(skillSettingsPath(dir))).toBe(false);
  });

  test("settings and choices run through the lock given to the store", () => {
    const dir = newStateDir();
    let calls = 0;
    const counting: StoreLock = (fn) => {
      calls += 1;
      return fn();
    };
    const store = new SkillSettingsStore(dir, counting);
    const a = userVersion("alpha", hash(1));
    const b = userVersion("beta", hash(2));

    store.set(userKey("alpha"), { use: "manual" }, person);
    store.choose(a, b, a, person);
    expect(calls).toBe(2);
  });

  test("names like __proto__ and constructor are ordinary skill names", () => {
    const dir = newStateDir();
    const store = new SkillSettingsStore(dir, lock);

    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(store.get(userKey(name))).toBeNull();
      expect(store.chosen(userVersion(name, hash(1)), userVersion(`${name}-other`, hash(2)))).toBeNull();
    }

    expect(store.set(userKey("__proto__"), { use: "manual" }, person)).toEqual({ use: "manual" });
    expect(store.set(userKey("constructor"), { pinned: true }, person)).toEqual({ pinned: true });
    expect(store.get(userKey("__proto__"))).toEqual({ use: "manual" });
    expect(store.get(userKey("constructor"))).toEqual({ pinned: true });
    expect(store.list().map((record) => record.key.name)).toEqual(["__proto__", "constructor"]);
    expect(store.get(userKey("toString"))).toBeNull();

    const a = userVersion("__proto__", hash(1));
    const b = userVersion("constructor", hash(2));
    store.choose(a, b, a, person);
    expect(store.chosen(b, a)).toEqual(a);
    expect(new SkillSettingsStore(dir, lock).get(userKey("hasOwnProperty"))).toBeNull();
  });

  test("a damaged settings file is reported and left alone", () => {
    const dir = newStateDir();
    const path = skillSettingsPath(dir);
    const store = new SkillSettingsStore(dir, lock);
    const a = userVersion("alpha", hash(1));
    const b = userVersion("beta", hash(2));
    const damaged = [
      "{",
      "[]",
      JSON.stringify({ version: 2, settings: [], choices: [] }),
      JSON.stringify({
        version: 1,
        settings: [{ key: { layer: "user", name: "alpha" }, setting: { use: "sometimes" } }],
        choices: [],
      }),
      JSON.stringify({
        version: 1,
        settings: [{ key: { layer: "user", name: "alpha", dir: "some-folder" }, setting: {} }],
        choices: [],
      }),
      JSON.stringify({ version: 1, settings: [], choices: [], extra: true }),
    ];

    for (const text of damaged) {
      writeFileSync(path, text);
      expect(() => store.get(userKey("alpha"))).toThrow(path);
      expect(() => store.list()).toThrow(path);
      expect(() => store.set(userKey("alpha"), { use: "manual" }, person)).toThrow(path);
      expect(() => store.choose(a, b, a, person)).toThrow(path);
      expect(() => store.chosen(a, b)).toThrow(path);
      expect(readFileSync(path, "utf8")).toBe(text);
    }
  });
});
