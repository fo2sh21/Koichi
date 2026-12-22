import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { runPricingRefreshCommand, runPricingShowCommand } from "../src/runtime/pricing-cmd.ts";
import { runCalibrateCommand } from "../src/runtime/calibrate-cmd.ts";
import { runQuotaCommand } from "../src/runtime/quota-cmd.ts";
import { resolveCliLiveOptions } from "../src/runtime/cli-live.ts";
import { listModels } from "../src/daemon/models-list.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(config: unknown) {
  const base = mkdtempSync(join(tmpdir(), "rt8m-cfg-"));
  dirs.push(base);
  const projectRoot = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const userCfg = join(base, "config.jsonc");
  writeFileSync(userCfg, JSON.stringify(config));
  return { projectRoot, stateDir, userCfg };
}

async function withUserConfig<T>(userCfg: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = userCfg;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prev;
  }
}

test("#394: invalid config returns exit code 2 with readable error in every CLI command", async () => {
  const { projectRoot, stateDir, userCfg } = setup({ context: { softWindow: 500 } });
  const knownTools = defaultCatalog().knownTools;
  await withUserConfig(userCfg, async () => {
    const show = runPricingShowCommand("opencode-go/glm-5", { stateDir, projectRoot, knownTools });
    expect(show.exitCode).toBe(2);
    expect(show.output).toContain("context.softWindow");

    const refresh = await runPricingRefreshCommand({
      stateDir,
      projectRoot,
      knownTools,
      fetch: (() => Promise.reject(new Error("network must not be called"))) as unknown as typeof fetch,
    });
    expect(refresh.exitCode).toBe(2);
    expect(refresh.output).toContain("context.softWindow");

    const calibrate = await runCalibrateCommand({
      stateDir,
      projectRoot,
      knownTools,
      provider: "opencode-go",
      fetch: (() => Promise.reject(new Error("network must not be called"))) as unknown as typeof fetch,
    });
    expect(calibrate.exitCode).toBe(2);
    expect(calibrate.output).toContain("context.softWindow");

    const quota = await runQuotaCommand({ stateDir, projectRoot, knownTools }, () => Promise.reject(new Error("must not read")));
    expect(quota.exitCode).toBe(2);
    expect(quota.output).toContain("context.softWindow");

    const live = resolveCliLiveOptions(defaultCatalog(), [], stateDir, projectRoot);
    expect(live.ok).toBe(false);
    if (!live.ok) {
      expect(live.exitCode).toBe(2);
      expect(live.output).toContain("context.softWindow");
    }
  });
});

test("#394: daemon models.list surfaces an RPC error instead of crashing on invalid config", async () => {
  const { projectRoot, stateDir, userCfg } = setup({ context: { softWindow: 500 } });
  await withUserConfig(userCfg, () => {
    let thrown: unknown;
    try {
      listModels(stateDir, projectRoot, defaultCatalog().knownTools);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("context.softWindow");
    expect((thrown as { code?: unknown }).code).toBe(ERROR_CODES.invalid_state);
  });
});

test("#394: valid config still works unchanged", async () => {
  const { projectRoot, stateDir, userCfg } = setup({ context: { softWindow: 120_000 } });
  const knownTools = defaultCatalog().knownTools;
  await withUserConfig(userCfg, () => {
    const show = runPricingShowCommand("opencode-go/does-not-exist", { stateDir, projectRoot, knownTools });
    expect(show.exitCode).toBe(1);
    const models = listModels(stateDir, projectRoot, knownTools, { OPENCODE_GO_API_KEY: "test-key" });
    expect(models.providers.length).toBeGreaterThan(0);
  });
});
