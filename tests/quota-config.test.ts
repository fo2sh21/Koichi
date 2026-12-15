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
  const dir = mkdtempSync(join(tmpdir(), "lma-quota-cfg-"));
  dirs.push(dir);
  return dir;
}

describe("quota operator config", () => {
  test("accepts valid quota fields and partial configs", () => {
    const dir = freshDir();
    const p1 = join(dir, "c1.json");
    writeFileSync(
      p1,
      JSON.stringify({ quota: { stopAtPercent: 85.5, minBalance: 2.5, everyTurns: 4, enabled: true } }),
      "utf8",
    );
    const r1 = readConfigFile(p1);
    expect(r1?.config.quota).toEqual({ stopAtPercent: 85.5, minBalance: 2.5, everyTurns: 4, enabled: true });
    expect(r1?.warnings).toEqual([]);

    const p2 = join(dir, "c2.json");
    writeFileSync(
      p2,
      JSON.stringify({ quota: { stopAtPercent: 1, minBalance: 0, everyTurns: 1, enabled: false } }),
      "utf8",
    );
    expect(readConfigFile(p2)?.config.quota).toEqual({
      stopAtPercent: 1,
      minBalance: 0,
      everyTurns: 1,
      enabled: false,
    });

    const p3 = join(dir, "c3.json");
    writeFileSync(p3, JSON.stringify({ quota: { stopAtPercent: 100 } }), "utf8");
    expect(readConfigFile(p3)?.config.quota).toEqual({ stopAtPercent: 100 });

    const p4 = join(dir, "c4.json");
    const ghLikeToken = "ghu_" + "a".repeat(24);
    writeFileSync(
      p4,
      JSON.stringify({
        quota: {
          sources: {
            alpha: { enabled: true, token: ghLikeToken },
            beta: { enabled: false },
            gamma: {},
          },
        },
      }),
      "utf8",
    );
    const r4 = readConfigFile(p4);
    expect(r4?.config.quota).toEqual({
      sources: { alpha: { enabled: true, token: ghLikeToken }, beta: { enabled: false }, gamma: {} },
    });
    expect(r4?.warnings).toEqual([]);
  });

  test("rejects invalid quota containers and field values with path and field name", () => {
    const dir = freshDir();
    const cases: Array<{ body: unknown; fragment: string }> = [
      { body: { quota: null }, fragment: "quota must be an object" },
      { body: { quota: [] }, fragment: "quota must be an object" },
      { body: { quota: "yes" }, fragment: "quota must be an object" },
      { body: { quota: { stopAtPercent: 0 } }, fragment: "quota.stopAtPercent" },
      { body: { quota: { stopAtPercent: -10 } }, fragment: "quota.stopAtPercent" },
      { body: { quota: { stopAtPercent: 100.1 } }, fragment: "quota.stopAtPercent" },
      { body: { quota: { stopAtPercent: "95" } }, fragment: "quota.stopAtPercent" },
      { body: { quota: { stopAtPercent: null } }, fragment: "quota.stopAtPercent" },
      { body: { quota: { minBalance: -0.01 } }, fragment: "quota.minBalance" },
      { body: { quota: { minBalance: -5 } }, fragment: "quota.minBalance" },
      { body: { quota: { minBalance: "0" } }, fragment: "quota.minBalance" },
      { body: { quota: { minBalance: null } }, fragment: "quota.minBalance" },
      { body: { quota: { everyTurns: 0 } }, fragment: "quota.everyTurns" },
      { body: { quota: { everyTurns: -1 } }, fragment: "quota.everyTurns" },
      { body: { quota: { everyTurns: 1.5 } }, fragment: "quota.everyTurns" },
      { body: { quota: { everyTurns: "10" } }, fragment: "quota.everyTurns" },
      { body: { quota: { enabled: "true" } }, fragment: "quota.enabled" },
      { body: { quota: { enabled: 1 } }, fragment: "quota.enabled" },
      { body: { quota: { enabled: null } }, fragment: "quota.enabled" },
      { body: { quota: { sources: null } }, fragment: "quota.sources must be an object" },
      { body: { quota: { sources: [] } }, fragment: "quota.sources must be an object" },
      { body: { quota: { sources: "yes" } }, fragment: "quota.sources must be an object" },
      { body: { quota: { sources: { alpha: null } } }, fragment: "quota.sources.alpha must be an object" },
      { body: { quota: { sources: { alpha: [] } } }, fragment: "quota.sources.alpha must be an object" },
      { body: { quota: { sources: { alpha: true } } }, fragment: "quota.sources.alpha must be an object" },
      { body: { quota: { sources: { alpha: { enabled: "true" } } } }, fragment: "quota.sources.alpha.enabled" },
      { body: { quota: { sources: { alpha: { enabled: 1 } } } }, fragment: "quota.sources.alpha.enabled" },
      { body: { quota: { sources: { alpha: { enabled: null } } } }, fragment: "quota.sources.alpha.enabled" },
      { body: { quota: { sources: { alpha: { token: "" } } } }, fragment: "quota.sources.alpha.token" },
      { body: { quota: { sources: { alpha: { token: "   " } } } }, fragment: "quota.sources.alpha.token" },
      { body: { quota: { sources: { alpha: { token: 123 } } } }, fragment: "quota.sources.alpha.token" },
      { body: { quota: { sources: { alpha: { token: null } } } }, fragment: "quota.sources.alpha.token" },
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

  test("warns on unknown keys inside quota and quota.sources and drops them", () => {
    const dir = freshDir();
    const path = join(dir, "warn.json");
    writeFileSync(
      path,
      JSON.stringify({ quota: { stopAtPercent: 90, extraFlag: true, sources: { alpha: { enabled: true, extra: 1 } } } }),
      "utf8",
    );
    const got = readConfigFile(path);
    expect(got?.config.quota).toEqual({ stopAtPercent: 90, sources: { alpha: { enabled: true } } });
    expect(got?.warnings).toEqual([
      `operator config ${path}: unknown key "quota.extraFlag" ignored`,
      `operator config ${path}: unknown key "quota.sources.alpha.extra" ignored`,
    ]);
  });

  test("mergeConfigs merges quota field by field and omits it when absent", () => {
    expect("quota" in mergeConfigs({ instructions: "a" }, null)).toBe(false);
    expect(
      mergeConfigs(
        {
          quota: {
            stopAtPercent: 80,
            minBalance: 1,
            everyTurns: 5,
            sources: { alpha: { enabled: true, token: "tok-1" }, beta: { enabled: false } },
          },
        },
        {
          quota: {
            minBalance: 2.5,
            everyTurns: 12,
            sources: { beta: { enabled: true, token: "tok-2" }, gamma: { enabled: true } },
          },
        },
        { quota: { enabled: false, sources: { alpha: {} } } },
      ),
    ).toEqual({
      quota: {
        stopAtPercent: 80,
        minBalance: 2.5,
        everyTurns: 12,
        enabled: false,
        sources: {
          alpha: { enabled: true, token: "tok-1" },
          beta: { enabled: true, token: "tok-2" },
          gamma: { enabled: true },
        },
      },
    });
    expect(mergeConfigs({ quota: { stopAtPercent: 75 } }, { quota: {} })).toEqual({
      quota: { stopAtPercent: 75 },
    });
  });

  test("merges quota across user, project, and local config files", () => {
    const savedUserCfg = process.env[USER_CONFIG_ENV];
    try {
      delete process.env[USER_CONFIG_ENV];
      const base = freshDir();
      const state = join(base, "state");
      const proj = join(base, "proj");
      mkdirSync(state, { recursive: true });
      mkdirSync(join(proj, APP_DIR), { recursive: true });

      writeFileSync(join(base, "config.json"), JSON.stringify({ quota: { stopAtPercent: 80, everyTurns: 5 } }), "utf8");
      writeFileSync(join(proj, APP_DIR, "config.json"), JSON.stringify({ quota: { everyTurns: 8 } }), "utf8");
      writeFileSync(join(proj, APP_DIR, "config.local.json"), JSON.stringify({ quota: { enabled: false } }), "utf8");

      trustCliProject(state, proj);
      const loaded = loadCliOperatorConfig(state, proj, defaultCatalog().knownTools);
      expect(loaded.quota).toEqual({ stopAtPercent: 80, everyTurns: 8, enabled: false });
      expect(loaded.warnings).toEqual([]);
    } finally {
      if (savedUserCfg === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = savedUserCfg;
    }
  });
});
