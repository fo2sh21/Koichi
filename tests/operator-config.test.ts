import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR, USER_CONFIG_ENV } from "../src/core/app-name.ts";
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

  test("the user config env var overrides the user path", () => {
    const dir = freshDir();
    const custom = join(dir, "custom.json");
    const prev = process.env[USER_CONFIG_ENV];
    process.env[USER_CONFIG_ENV] = custom;
    try {
      expect(userConfigPath()).toBe(custom);
      expect(projectConfigPath(dir)).toBe(join(dir, APP_DIR, "config.json"));
    } finally {
      if (prev === undefined) {
        delete process.env[USER_CONFIG_ENV];
      } else {
        process.env[USER_CONFIG_ENV] = prev;
      }
    }
  });

  test("unknown keys are warned about and ignored; $schema is silent", () => {
    const dir = freshDir();
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ $schema: "x", model: "m", instructions: "i" }), "utf8");
    const got = readConfigFile(path);
    expect(got?.config).toEqual({ instructions: "i" });
    expect(got?.warnings).toHaveLength(1);
    expect(got?.warnings[0]).toContain(path);
    expect(got?.warnings[0]).toContain('unknown key "model" ignored');
  });

  test("comments and trailing commas are accepted", () => {
    const dir = freshDir();
    const path = join(dir, "config.json");
    writeFileSync(path, "// top\n{\n  /* block */ \"instructions\": \"a // not a comment\",\n  \"fallback\": [\"x\",],\n}\n", "utf8");
    const got = readConfigFile(path);
    expect(got?.config).toEqual({ instructions: "a // not a comment", fallback: ["x"] });
    expect(got?.warnings).toEqual([]);
  });

  test("a provider key may hold a secret", () => {
    const dir = freshDir();
    const path = join(dir, "config.json");
    const key = "sk-" + "a".repeat(40);
    writeFileSync(path, JSON.stringify({ providers: { "opencode-go": { apiKey: key, model: "m" } } }), "utf8");
    const got = readConfigFile(path);
    expect(got?.config.providers).toEqual({ "opencode-go": { apiKey: key, model: "m" } });
  });

  test("bad provider entries are errors; unknown provider fields warn", () => {
    const dir = freshDir();
    const bad: Array<{ body: string; reason: string }> = [
      { body: JSON.stringify({ providers: [] }), reason: "providers must be an object" },
      { body: JSON.stringify({ providers: { a: 1 } }), reason: "providers.a must be an object" },
      { body: JSON.stringify({ providers: { a: { apiKey: 5 } } }), reason: "providers.a.apiKey must be a string" },
    ];
    for (let i = 0; i < bad.length; i++) {
      const c = bad[i] as { body: string; reason: string };
      const path = join(dir, `provider-bad-${i}.json`);
      writeFileSync(path, c.body, "utf8");
      let message = "";
      try {
        readConfigFile(path);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain(c.reason);
    }
    const path = join(dir, "provider-warn.json");
    writeFileSync(path, JSON.stringify({ providers: { a: { color: "red" } } }), "utf8");
    const got = readConfigFile(path);
    expect(got?.config.providers).toEqual({ a: {} });
    expect(got?.warnings).toHaveLength(1);
    expect(got?.warnings[0]).toContain('unknown key "providers.a.color" ignored');
  });

  test("merge takes any number of layers", () => {
    expect(
      mergeConfigs(
        { instructions: "u", providers: { a: { model: "m1", apiKey: "k" } } },
        { fallback: ["a"] },
        { instructions: "l", fallback: ["b"], providers: { a: { model: "m2" } } },
      ),
    ).toEqual({ instructions: "u\n\nl", fallback: ["b"], providers: { a: { model: "m2", apiKey: "k" } } });
  });

  test("an approvals.allow list is accepted", () => {
    const dir = freshDir();
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ approvals: { allow: ["write_file", "network_call"] } }), "utf8");
    const got = readConfigFile(path);
    expect(got?.config).toEqual({ approvals: { allow: ["write_file", "network_call"] } });
    expect(got?.warnings).toEqual([]);
  });

  test("a non-object approvals is refused", () => {
    const dir = freshDir();
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ approvals: ["write_file"] }), "utf8");
    let message = "";
    try {
      readConfigFile(path);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(path);
    expect(message).toContain("approvals must be an object");
  });

  test("a non-string approvals.allow is refused", () => {
    const dir = freshDir();
    const cases = [JSON.stringify({ approvals: { allow: "write_file" } }), JSON.stringify({ approvals: { allow: ["write_file", 1] } })];
    for (let i = 0; i < cases.length; i++) {
      const path = join(dir, `allow-bad-${i}.json`);
      writeFileSync(path, cases[i]!, "utf8");
      let message = "";
      try {
        readConfigFile(path);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain(path);
      expect(message).toContain("approvals.allow must be an array of strings");
    }
  });

  test("unknown approvals keys warn and are dropped", () => {
    const dir = freshDir();
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ approvals: { allow: ["write_file"], extra: true } }), "utf8");
    const got = readConfigFile(path);
    expect(got?.config).toEqual({ approvals: { allow: ["write_file"] } });
    expect(got?.warnings).toHaveLength(1);
    expect(got?.warnings[0]).toContain(path);
    expect(got?.warnings[0]).toContain('unknown key "approvals.extra" ignored');
  });

  test("approvals.allow merges as a union in file order without duplicates", () => {
    expect(
      mergeConfigs({ approvals: { allow: ["write_file", "read_file"] } }, { fallback: ["a"] }, { approvals: { allow: ["read_file", "network_call"] } }, {
        approvals: { allow: ["write_file", "gui_action"] },
      }),
    ).toEqual({ fallback: ["a"], approvals: { allow: ["write_file", "read_file", "network_call", "gui_action"] } });
  });

  test("approvals is absent from merged output when no layer sets it", () => {
    expect(mergeConfigs({ instructions: "u" }, { fallback: ["a"] })).toEqual({ instructions: "u", fallback: ["a"] });
    expect("approvals" in mergeConfigs(null, null)).toBe(false);
  });
});
