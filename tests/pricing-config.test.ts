import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_DIR, USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { mergeConfigs, readConfigFile } from "../src/config/operator.ts";
import { loadCliOperatorConfig, trustCliProject } from "../src/runtime/operator-setup.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-pricing-cfg-"));
  dirs.push(dir);
  return dir;
}

describe("pricing operator config", () => {
  test("accepts valid pricing fields, models, and providers", () => {
    const dir = freshDir();
    const p1 = join(dir, "c1.json");
    writeFileSync(
      p1,
      JSON.stringify({
        pricing: {
          fetch: false,
          url: "https://example.test/prices.json",
          models: {
            "deepseek/deepseek-flash": { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
            "openrouter/qwen/qwen3": { input: 0, output: 0 },
          },
          providers: { "my-ds": "deepseek" },
        },
      }),
      "utf8",
    );
    const r1 = readConfigFile(p1);
    expect(r1?.config.pricing).toEqual({
      fetch: false,
      url: "https://example.test/prices.json",
      models: {
        "deepseek/deepseek-flash": { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 },
        "openrouter/qwen/qwen3": { input: 0, output: 0 },
      },
      providers: { "my-ds": "deepseek" },
    });
    expect(r1?.warnings).toEqual([]);
  });

  test("rejects invalid pricing containers, URLs, model keys, prices, and providers", () => {
    const dir = freshDir();
    const cases: Array<{ body: unknown; fragment: string }> = [
      { body: { pricing: null }, fragment: "pricing must be an object" },
      { body: { pricing: [] }, fragment: "pricing must be an object" },
      { body: { pricing: "no" }, fragment: "pricing must be an object" },
      { body: { pricing: { fetch: "false" } }, fragment: "pricing.fetch must be a boolean" },
      { body: { pricing: { url: 123 } }, fragment: "pricing.url must be a non-empty string" },
      { body: { pricing: { url: "" } }, fragment: "pricing.url must be a non-empty string" },
      { body: { pricing: { url: "   " } }, fragment: "pricing.url must be a non-empty string" },
      { body: { pricing: { models: null } }, fragment: "pricing.models must be an object" },
      { body: { pricing: { models: [] } }, fragment: "pricing.models must be an object" },
      { body: { pricing: { models: { "deepseek-flash": { input: 1, output: 2 } } } }, fragment: 'key must be "<provider>/<model>"' },
      { body: { pricing: { models: { "/deepseek-flash": { input: 1, output: 2 } } } }, fragment: 'key must be "<provider>/<model>"' },
      { body: { pricing: { models: { "deepseek/": { input: 1, output: 2 } } } }, fragment: 'key must be "<provider>/<model>"' },
      { body: { pricing: { models: { "a/b": null } } }, fragment: "pricing.models.a/b must be an object" },
      { body: { pricing: { models: { "a/b": { input: 1 } } } }, fragment: "pricing.models.a/b requires input and output" },
      { body: { pricing: { models: { "a/b": { output: 1 } } } }, fragment: "pricing.models.a/b requires input and output" },
      { body: { pricing: { models: { "a/b": { input: -1, output: 1 } } } }, fragment: "pricing.models.a/b.input must be a finite number >= 0" },
      { body: { pricing: { models: { "a/b": { input: "1", output: 1 } } } }, fragment: "pricing.models.a/b.input must be a finite number >= 0" },
      { body: { pricing: { models: { "a/b": { input: 1, output: -0.01 } } } }, fragment: "pricing.models.a/b.output must be a finite number >= 0" },
      { body: { pricing: { models: { "a/b": { input: 1, output: 2, cacheRead: -1 } } } }, fragment: "pricing.models.a/b.cacheRead" },
      { body: { pricing: { models: { "a/b": { input: 1, output: 2, cacheWrite: "0" } } } }, fragment: "pricing.models.a/b.cacheWrite" },
      { body: { pricing: { providers: null } }, fragment: "pricing.providers must be an object" },
      { body: { pricing: { providers: [] } }, fragment: "pricing.providers must be an object" },
      { body: { pricing: { providers: { ds: "" } } }, fragment: "pricing.providers.ds must be a non-empty string" },
      { body: { pricing: { providers: { ds: 42 } } } , fragment: "pricing.providers.ds must be a non-empty string" },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const path = join(dir, `bad-${i}.json`);
      writeFileSync(path, JSON.stringify(c.body), "utf8");
      let message = "";
      try {
        readConfigFile(path);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toContain(`operator config ${path}:`);
      expect(message).toContain(c.fragment);
    }
  });

  test("warns on unknown keys inside pricing and pricing.models and drops them", () => {
    const dir = freshDir();
    const path = join(dir, "warn.json");
    writeFileSync(
      path,
      JSON.stringify({
        pricing: {
          fetch: true,
          extraTop: 1,
          models: { "a/b": { input: 1, output: 2, extraField: 3 } },
        },
      }),
      "utf8",
    );
    const got = readConfigFile(path);
    expect(got?.config.pricing).toEqual({
      fetch: true,
      models: { "a/b": { input: 1, output: 2 } },
    });
    expect(got?.warnings).toEqual([
      `operator config ${path}: unknown key "pricing.extraTop" ignored`,
      `operator config ${path}: unknown key "pricing.models.a/b.extraField" ignored`,
    ]);
  });

  test("mergeConfigs merges pricing across user, project, and local files", () => {
    const savedUserCfg = process.env[USER_CONFIG_ENV];
    try {
      delete process.env[USER_CONFIG_ENV];
      const base = freshDir();
      const state = join(base, "state");
      const proj = join(base, "proj");
      mkdirSync(state, { recursive: true });
      mkdirSync(join(proj, APP_DIR), { recursive: true });

      writeFileSync(
        join(base, "config.json"),
        JSON.stringify({
          pricing: {
            fetch: true,
            models: { "a/m1": { input: 1, output: 2, cacheRead: 0.5 } },
            providers: { custom: "deepseek" },
          },
        }),
        "utf8",
      );
      writeFileSync(
        join(proj, APP_DIR, "config.json"),
        JSON.stringify({
          pricing: {
            models: { "a/m1": { input: 1.5, output: 3 }, "b/m2": { input: 4, output: 8 } },
            providers: { other: "openrouter" },
          },
        }),
        "utf8",
      );
      writeFileSync(
        join(proj, APP_DIR, "config.local.json"),
        JSON.stringify({ pricing: { fetch: false } }),
        "utf8",
      );

      trustCliProject(state, proj);
      const loaded = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect(loaded.pricing).toEqual({
        fetch: false,
        models: {
          "a/m1": { input: 1.5, output: 3, cacheRead: 0.5 },
          "b/m2": { input: 4, output: 8 },
        },
        providers: { custom: "deepseek", other: "openrouter" },
      });
      expect(loaded.warnings).toEqual([]);
      expect("pricing" in mergeConfigs({ instructions: "x" }, null)).toBe(false);
    } finally {
      if (savedUserCfg === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = savedUserCfg;
    }
  });
});
