import type { PricingConfig } from "../config/pricing-config.ts";
import { deepFreeze } from "../core/freeze.ts";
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

export interface PeakSchedule {
  readonly utcWindows: readonly (readonly [number, number])[];
  readonly weekdaysOnly: boolean;
}

export interface PriceEntry {
  readonly model: string;
  readonly aliases?: readonly string[];
  readonly inputPerM: number;
  readonly cachedInputPerM: number;
  readonly outputPerM: number;
  readonly peak?: PeakSchedule;
  readonly offPeakFactor?: number;
  readonly source: string;
  readonly date: string;
}

export type PriceTable = Readonly<Record<string, readonly PriceEntry[]>>;

export interface PriceTurnContext {
  profile: Pick<DialectProfile, "id" | "cachedInsideInput" | "reportsPrice">;
  providerName?: string;
  model?: string;
  table?: PriceTable;
  pricing?: PricingConfig;
  catalog?: PriceCatalogSource;
  nowMs: number;
}

const DEEPSEEK_SOURCE = "https://api-docs.deepseek.com/quick_start/pricing";
const DEEPSEEK_DATE = "2026-11-19";
const DEEPSEEK_PEAK: PeakSchedule = {
  utcWindows: [
    [1, 4],
    [6, 10],
  ],
  weekdaysOnly: true,
};

export const PRICE_TABLE: PriceTable = deepFreeze({
  deepseek: [
    {
      model: "deepseek-flash",
      aliases: ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"],
      inputPerM: 0.3,
      cachedInputPerM: 0.006,
      outputPerM: 1.2,
      peak: DEEPSEEK_PEAK,
      offPeakFactor: 0.5,
      source: DEEPSEEK_SOURCE,
      date: DEEPSEEK_DATE,
    },
    {
      model: "deepseek-v4-pro",
      inputPerM: 1.32,
      cachedInputPerM: 0.044,
      outputPerM: 3.96,
      peak: DEEPSEEK_PEAK,
      offPeakFactor: 0.5,
      source: DEEPSEEK_SOURCE,
      date: DEEPSEEK_DATE,
    },
  ],
});

function isPeakUtc(peak: PeakSchedule, nowMs: number): boolean {
  const d = new Date(nowMs);
  if (peak.weekdaysOnly) {
    const day = d.getUTCDay();
    if (day === 0 || day === 6) return false;
  }
  const hour = d.getUTCHours();
  return peak.utcWindows.some(([start, end]) => hour >= start && hour < end);
}

function rateMultiplier(entry: PriceEntry, nowMs: number): number | null {
  if (!entry.peak) return 1;
  if (!Number.isFinite(nowMs)) return null;
  return isPeakUtc(entry.peak, nowMs) ? 1 : (entry.offPeakFactor ?? 1);
}

function lookupEntry(table: PriceTable | undefined, profileId: string, model: string | undefined): PriceEntry | undefined {
  if (!table || !model || !Object.hasOwn(table, profileId)) return undefined;
  return table[profileId]?.find((e) => e.model === model || (e.aliases?.includes(model) ?? false));
}

interface TokenCounts {
  uncachedInput: number;
  cachedRead: number;
  cacheWrite: number;
  output: number;
  contextTokens: number;
}

function extractTokenCounts(usage: Usage, cachedInsideInput: boolean | undefined): TokenCounts | null {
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
  const uncachedInput = cachedInsideInput ? usage.inputTokens - cachedRead : usage.inputTokens;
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
  const tokens = extractTokenCounts(usage, ctx.profile.cachedInsideInput);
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
  if (resolved) {
    const usd = computeUsd(tokens, resolved.prices);
    return usd === null ? { usd: null } : { usd, source: resolved.source };
  }
  if (ctx.catalog !== undefined) return { usd: null };

  const entry = lookupEntry(ctx.table, ctx.profile.id, ctx.model);
  if (!entry) return { usd: null };
  const mult = rateMultiplier(entry, ctx.nowMs);
  if (mult === null) return { usd: null };
  const usd = computeUsd(tokens, {
    inputPerM: entry.inputPerM * mult,
    cachedReadPerM: entry.cachedInputPerM * mult,
    cacheWritePerM: 0,
    outputPerM: entry.outputPerM * mult,
  });
  return usd === null ? { usd: null } : { usd, source: "table" };
}

export function priceTurn(usage: Usage, ctx: PriceTurnContext): number | null {
  return priceTurnWithSource(usage, ctx).usd;
}
