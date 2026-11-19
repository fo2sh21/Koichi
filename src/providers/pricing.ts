import type { PricingConfig } from "../config/pricing-config.ts";
import { lookupCost, type LoadedPriceCatalog } from "./price-catalog.ts";
import { resolvePrices, type ResolvedPrices } from "./price-resolve.ts";
import type { DialectProfile } from "./profiles.ts";
import type { PriceSource, Usage } from "./types.ts";

export type { PriceSource };

export type PriceCatalogSource = Pick<LoadedPriceCatalog, "catalog" | "source">;

export interface PriceTurnResult {
  usd: number | null;
  source?: PriceSource;
}

export interface PriceTurnContext {
  profile: Pick<DialectProfile, "id" | "cachedInsideInput" | "cacheWriteInsideInput" | "reportsPrice">;
  providerName?: string;
  model?: string;
  pricing?: PricingConfig;
  catalog?: PriceCatalogSource;
  nowMs: number;
}

interface TokenCounts {
  uncachedInput: number;
  cachedRead: number;
  cacheWrite: number;
  output: number;
  contextTokens: number;
}

function extractTokenCounts(
  usage: Usage,
  cachedInsideInput: boolean | undefined,
  cacheWriteInsideInput: boolean | undefined,
): TokenCounts | null {
  const cachedRead = usage.cacheReadTokens ?? 0;
  const cacheWrite = usage.cacheWriteTokens ?? 0;
  if (
    !Number.isFinite(usage.inputTokens) ||
    !Number.isFinite(usage.outputTokens) ||
    !Number.isFinite(cachedRead) ||
    !Number.isFinite(cacheWrite)
  ) {
    return null;
  }
  if (usage.inputTokens < 0 || usage.outputTokens < 0 || cachedRead < 0 || cacheWrite < 0) {
    return null;
  }
  const uncachedInput =
    usage.inputTokens - (cachedInsideInput ? cachedRead : 0) - (cacheWriteInsideInput ? cacheWrite : 0);
  if (uncachedInput < 0) return null;
  const contextTokens = cachedInsideInput ? usage.inputTokens : usage.inputTokens + cachedRead;
  return { uncachedInput, cachedRead, cacheWrite, output: usage.outputTokens, contextTokens };
}

function computeUsd(tokens: TokenCounts, prices: ResolvedPrices): number | null {
  const usd =
    (tokens.uncachedInput * prices.inputPerM +
      tokens.cachedRead * prices.cachedReadPerM +
      tokens.cacheWrite * prices.cacheWritePerM +
      tokens.output * prices.outputPerM) /
    1_000_000;
  return Number.isFinite(usd) ? usd : null;
}

export function lookupModelPrices(opts: {
  providerName: string;
  profileId: string;
  model: string;
  pricing?: PricingConfig;
  catalog?: PriceCatalogSource;
  contextTokens: number;
  nowMs: number;
}): { prices: ResolvedPrices; source: "config" | "catalog" | "snapshot" } | null {
  const models = opts.pricing?.models;
  const key = `${opts.providerName}/${opts.model}`;
  if (models && Object.hasOwn(models, key)) {
    const m = models[key]!;
    return {
      prices: {
        inputPerM: m.input,
        cachedReadPerM: m.cacheRead ?? m.input,
        cacheWritePerM: m.cacheWrite ?? m.input,
        outputPerM: m.output,
      },
      source: "config",
    };
  }
  if (!opts.catalog) return null;
  const providersMap = opts.pricing?.providers;
  const catalogProvider =
    providersMap && Object.hasOwn(providersMap, opts.providerName) ? providersMap[opts.providerName]! : opts.profileId;
  const cost = lookupCost(opts.catalog.catalog, catalogProvider, opts.model);
  if (!cost) return null;
  const resolved = resolvePrices(cost, { contextTokens: opts.contextTokens, nowMs: opts.nowMs });
  if (!resolved) return null;
  return {
    prices: resolved,
    source: opts.catalog.source === "snapshot" ? "snapshot" : "catalog",
  };
}

export function priceTurnWithSource(usage: Usage, ctx: PriceTurnContext): PriceTurnResult {
  if (typeof usage.listCostUsd === "number" && Number.isFinite(usage.listCostUsd)) {
    return { usd: usage.listCostUsd, source: "provider" };
  }
  if (ctx.profile.reportsPrice === true && typeof usage.providerCostUsd === "number" && Number.isFinite(usage.providerCostUsd)) {
    return { usd: usage.providerCostUsd, source: "provider" };
  }
  if (!ctx.model) return { usd: null };
  const tokens = extractTokenCounts(usage, ctx.profile.cachedInsideInput, ctx.profile.cacheWriteInsideInput);
  if (!tokens) return { usd: null };

  const providerName = ctx.providerName ?? ctx.profile.id;
  const resolved = lookupModelPrices({
    providerName,
    profileId: ctx.profile.id,
    model: ctx.model,
    pricing: ctx.pricing,
    catalog: ctx.catalog,
    contextTokens: tokens.contextTokens,
    nowMs: ctx.nowMs,
  });
  if (!resolved) return { usd: null };
  const usd = computeUsd(tokens, resolved.prices);
  return usd === null ? { usd: null } : { usd, source: resolved.source };
}

export function priceTurn(usage: Usage, ctx: PriceTurnContext): number | null {
  return priceTurnWithSource(usage, ctx).usd;
}
