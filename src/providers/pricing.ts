import { deepFreeze } from "../core/freeze.ts";
import type { DialectProfile } from "./profiles.ts";
import type { Usage } from "./types.ts";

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
  model?: string;
  table?: PriceTable;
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

export function priceTurn(usage: Usage, ctx: PriceTurnContext): number | null {
  if (typeof usage.listCostUsd === "number" && Number.isFinite(usage.listCostUsd)) {
    return usage.listCostUsd;
  }
  if (ctx.profile.reportsPrice === true && typeof usage.providerCostUsd === "number" && Number.isFinite(usage.providerCostUsd)) {
    return usage.providerCostUsd;
  }
  const entry = lookupEntry(ctx.table, ctx.profile.id, ctx.model);
  if (!entry) return null;
  const mult = rateMultiplier(entry, ctx.nowMs);
  if (mult === null) return null;
  const cached = usage.cacheReadTokens ?? 0;
  if (!Number.isFinite(usage.inputTokens) || !Number.isFinite(usage.outputTokens) || !Number.isFinite(cached)) return null;
  if (usage.inputTokens < 0 || usage.outputTokens < 0 || cached < 0) return null;
  const uncached = ctx.profile.cachedInsideInput ? usage.inputTokens - cached : usage.inputTokens;
  if (uncached < 0) return null;
  return (
    (uncached * (entry.inputPerM * mult) +
      cached * (entry.cachedInputPerM * mult) +
      usage.outputTokens * (entry.outputPerM * mult)) /
    1_000_000
  );
}
