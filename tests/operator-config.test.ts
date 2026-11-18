import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeConfigs, projectConfigPath, readConfigFile, userConfigPath } from "../src/config/operator.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-config-"));
  dirs.push(dir);
  return dir;
}

describe("operator config files", () => {
  test("a missing file reads as null", () => {
    const dir = freshDir();
    expect(readConfigFile(join(dir, "missing.json"))).toBeNull();
  });

  test("a valid file keeps only the keys present", () => {
    const dir = freshDir();
    const path = join(dir, "config.json");
    const text = JSON.stringify({ instructions: "use tabs" });
    writeFileSync(path, text, "utf8");
    const got = readConfigFile(path);
    expect(got).not.toBeNull();
    expect(got?.config).toEqual({ instructions: "use tabs" });
    expect(got?.text).toBe(readFileSync(path, "utf8"));
    expect(got?.path).toBe(path);
  });

  test("invalid files are refused with the file named", () => {
    const dir = freshDir();
    const cases: Array<{ body: string; reason: string }> = [
      { body: "not json", reason: "invalid JSON" },
      { body: "[]", reason: "must be a JSON object" },
      { body: JSON.stringify({ model: "x" }), reason: 'unknown key "model"' },
      { body: JSON.stringify({ instructions: 5 }), reason: "instructions must be a string" },
      { body: JSON.stringify({ fallback: ["a", 1] }), reason: "fallback must be an array of strings" },
    ];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i] as { body: string; reason: string };
      const path = join(dir, `bad-${i}.json`);
      writeFileSync(path, c.body, "utf8");
      let message = "";
      try {
        readConfigFile(path);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message.length > 0).toBe(true);
      expect(message).toContain(path);
      expect(message).toContain(c.reason);
    }
  });

  test("a file holding a secret is refused", () => {
    const dir = freshDir();
    const path = join(dir, "secret.json");
    const prefix = "key " + "sk-";
    const body = JSON.stringify({ instructions: prefix + "a".repeat(40) });
    writeFileSync(path, body, "utf8");
    let message = "";
    try {
      readConfigFile(path);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message.length > 0).toBe(true);
    expect(message).toContain("holds a secret value");
  });

  test("merge keeps both instructions, user first, and a project fallback replaces the user's", () => {
    expect(mergeConfigs({ instructions: "u", fallback: ["a"] }, { instructions: "p", fallback: ["b"] })).toEqual({
      instructions: "u\n\np",
      fallback: ["b"],
    });
    expect(mergeConfigs({ fallback: ["a"] }, {})).toEqual({ fallback: ["a"] });
    expect(mergeConfigs(null, null)).toEqual({});
    expect(mergeConfigs({ instructions: "" }, { instructions: "p" })).toEqual({ instructions: "p" });
  });

  test("LMA_USER_CONFIG overrides the user path", () => {
    const dir = freshDir();
    const custom = join(dir, "custom.json");
    const prev = process.env.LMA_USER_CONFIG;
    process.env.LMA_USER_CONFIG = custom;
    try {
      expect(userConfigPath()).toBe(custom);
      expect(projectConfigPath(dir)).toBe(join(dir, ".local-model-agent", "config.json"));
    } finally {
      if (prev === undefined) {
        delete process.env.LMA_USER_CONFIG;
      } else {
        process.env.LMA_USER_CONFIG = prev;
      }
    }
  });
});
