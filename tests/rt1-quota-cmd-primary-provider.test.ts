import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { runQuotaCommand } from "../src/runtime/quota-cmd.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("runQuotaCommand uses configured primary provider", () => {
  test("operator config with provider: deepseek and DEEPSEEK_API_KEY queries deepseek instead of failing", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt1-quotacmd-"));
    dirs.push(base);
    const stateDir = join(base, "state");
    const projectRoot = join(base, "proj");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    const cfgPath = join(base, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ provider: "deepseek" }), "utf8");

    const goEnv = ["OPENCODE", "GO", "API", "KEY"].join("_");
    const savedGo = process.env[goEnv];
    const savedDs = process.env.DEEPSEEK_API_KEY;
    const savedOr = process.env.OPENROUTER_API_KEY;
    const savedCfg = process.env[USER_CONFIG_ENV];
    delete process.env[goEnv];
    delete process.env.OPENROUTER_API_KEY;
    process.env.DEEPSEEK_API_KEY = "test-ds-key";
    process.env[USER_CONFIG_ENV] = cfgPath;

    try {
      const seenProviders: string[] = [];
      const res = await runQuotaCommand({ knownTools: defaultCatalog().knownTools, stateDir, projectRoot }, async (source) => {
        seenProviders.push(source.provider);
        return {
          source: source.provider,
          fetchedAtMs: 100,
          windows: [],
          balances: [{ currency: "USD", amount: 5.0, available: true }],
        };
      });
      expect(res.exitCode).toBe(0);
      expect(seenProviders).toEqual(["deepseek"]);
    } finally {
      if (savedGo === undefined) delete process.env[goEnv];
      else process.env[goEnv] = savedGo;
      if (savedDs === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = savedDs;
      if (savedOr === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = savedOr;
      if (savedCfg === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = savedCfg;
    }
  });
});
