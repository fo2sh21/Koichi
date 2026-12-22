import type { PriceCatalog } from "../providers/price-catalog.ts";
import { lookupModelPrices } from "../providers/pricing.ts";
import { sanitizedWriteErr, sanitizeCliText } from "./cli-sanitize.ts";
import { loadCliConfigOrError } from "./cli-config.ts";
import { loadRegistryPriceCatalog } from "./provider-registry.ts";

export interface PricingCommandOptions {
  stateDir: string;
  projectRoot: string;
  knownTools: ReadonlySet<string>;
  fetch?: typeof fetch;
  nowMs?: () => number;
  writeErr?: (line: string) => void;
}

function countCatalogModels(catalog: PriceCatalog): number {
  let count = 0;
  for (const providerId of Object.keys(catalog)) {
    count += Object.keys(catalog[providerId]!.models).length;
  }
  return count;
}

function splitModelSpec(spec: string): { provider: string; model: string } {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash === spec.length - 1) {
    throw new Error("usage: cli.ts pricing show <provider>/<model>");
  }
  return { provider: spec.slice(0, slash), model: spec.slice(slash + 1) };
}

export async function runPricingRefreshCommand(opts: PricingCommandOptions): Promise<{ exitCode: number; output: string }> {
  const writeErr = sanitizedWriteErr(opts.writeErr);
  const loadedConfig = loadCliConfigOrError(opts.stateDir, opts.projectRoot, opts.knownTools);
  if (!loadedConfig.ok) return { exitCode: loadedConfig.exitCode, output: loadedConfig.output };
  const { op } = loadedConfig;
  for (const w of op.warnings) writeErr(w);

  let fetchFailed = false;
  const loaded = loadRegistryPriceCatalog({
    stateDir: opts.stateDir,
    pricing: op.pricing,
    fetch: opts.fetch,
    nowMs: opts.nowMs,
    writeErr,
    forceRefresh: true,
    onFetchFailed: () => {
      fetchFailed = true;
    },
  });
  await loaded.refresh();

  const fetched = loaded.fetchedAtMs !== undefined ? new Date(loaded.fetchedAtMs).toISOString() : "never";
  const count = countCatalogModels(loaded.catalog);
  return {
    exitCode: fetchFailed ? 1 : 0,
    output: sanitizeCliText(`prices: ${loaded.source}, fetched ${fetched}, ${count} models`),
  };
}

export function runPricingShowCommand(spec: string, opts: PricingCommandOptions): { exitCode: number; output: string } {
  const { provider, model } = splitModelSpec(spec);
  const writeErr = sanitizedWriteErr(opts.writeErr);
  const loadedConfig = loadCliConfigOrError(opts.stateDir, opts.projectRoot, opts.knownTools);
  if (!loadedConfig.ok) return { exitCode: loadedConfig.exitCode, output: loadedConfig.output };
  const { op } = loadedConfig;
  for (const w of op.warnings) writeErr(w);

  const loaded = loadRegistryPriceCatalog({
    stateDir: opts.stateDir,
    pricing: op.pricing,
    fetch: opts.fetch,
    nowMs: opts.nowMs,
    writeErr,
  });
  const nowMs = (opts.nowMs ?? Date.now)();
  const resolved = lookupModelPrices({
    providerName: provider,
    profileId: provider,
    model,
    pricing: op.pricing,
    catalog: loaded,
    contextTokens: 0,
    nowMs,
  });
  if (!resolved) {
    return { exitCode: 1, output: sanitizeCliText(`unknown pricing for ${provider}/${model}`) };
  }
  const { prices, source } = resolved;
  return {
    exitCode: 0,
    output: sanitizeCliText(
      [
        `${provider}/${model} (${source})`,
        `input       ${prices.inputPerM}`,
        `cacheRead   ${prices.cachedReadPerM}`,
        `cacheWrite  ${prices.cacheWritePerM}`,
        `output      ${prices.outputPerM}`,
      ].join("\n"),
    ),
  };
}
