import type { Cost } from "./price-catalog.ts";
import { evalWhen, type PriceFacts } from "./price-when.ts";

export interface ResolvedPrices {
  inputPerM: number;
  cachedReadPerM: number;
  cacheWritePerM: number;
  outputPerM: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPriceNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function resolveCacheWrite(
  rawWrite: number | Readonly<Record<string, number>> | undefined,
  fallback: number,
): number {
  if (isPriceNumber(rawWrite)) return rawWrite;
  if (!isRecord(rawWrite)) return fallback;
  if (Object.hasOwn(rawWrite, "5m") && isPriceNumber(rawWrite["5m"])) {
    return rawWrite["5m"];
  }
  for (const key of Object.keys(rawWrite)) {
    const value = rawWrite[key];
    if (isPriceNumber(value)) return value;
  }
  return fallback;
}

function scaleAll(prices: ResolvedPrices, factor: number): void {
  prices.inputPerM *= factor;
  prices.cachedReadPerM *= factor;
  prices.cacheWritePerM *= factor;
  prices.outputPerM *= factor;
}

function applyInputFactor(prices: ResolvedPrices, inputFactor: unknown): void {
  if (isFiniteNumber(inputFactor)) {
    prices.inputPerM *= inputFactor;
    prices.cachedReadPerM *= inputFactor;
    prices.cacheWritePerM *= inputFactor;
    return;
  }
  if (!isRecord(inputFactor)) return;
  if (isFiniteNumber(inputFactor.price)) {
    prices.inputPerM *= inputFactor.price;
  }
  const cacheFactor = inputFactor.cache;
  if (isFiniteNumber(cacheFactor)) {
    prices.cachedReadPerM *= cacheFactor;
    prices.cacheWritePerM *= cacheFactor;
    return;
  }
  if (!isRecord(cacheFactor)) return;
  if (isFiniteNumber(cacheFactor.read)) {
    prices.cachedReadPerM *= cacheFactor.read;
  }
  if (isFiniteNumber(cacheFactor.write)) {
    prices.cacheWritePerM *= cacheFactor.write;
  }
}

function applyOutputFactor(prices: ResolvedPrices, outputFactor: unknown): void {
  if (isFiniteNumber(outputFactor)) {
    prices.outputPerM *= outputFactor;
    return;
  }
  if (!isRecord(outputFactor)) return;
  if (isFiniteNumber(outputFactor.price)) {
    prices.outputPerM *= outputFactor.price;
  }
}

function applyFactor(prices: ResolvedPrices, factor: unknown): void {
  if (isFiniteNumber(factor)) {
    scaleAll(prices, factor);
    return;
  }
  if (!isRecord(factor)) return;
  const textFactor = factor.text;
  if (isFiniteNumber(textFactor)) {
    scaleAll(prices, textFactor);
    return;
  }
  if (!isRecord(textFactor)) return;
  applyInputFactor(prices, textFactor.input);
  applyOutputFactor(prices, textFactor.output);
}

export function resolvePrices(cost: Cost | null | undefined, facts: PriceFacts): ResolvedPrices | null {
  if (!isRecord(cost) || !isRecord(cost.text)) return null;
  const rawInput = cost.text.input;
  const rawOutput = cost.text.output;
  if (!isRecord(rawInput) || !isRecord(rawOutput)) return null;
  if (!isPriceNumber(rawInput.price) || !isPriceNumber(rawOutput.price)) return null;

  let inputPrice = rawInput.price;
  let cacheRead = rawInput.cache?.read;
  let cacheWrite = rawInput.cache?.write;
  let outputPrice = rawOutput.price;

  for (const override of rawInput.overrides ?? []) {
    if (!evalWhen(override.when, facts)) continue;
    if (override.price !== undefined) inputPrice = override.price;
    if (override.cache?.read !== undefined) cacheRead = override.cache.read;
    if (override.cache?.write !== undefined) cacheWrite = override.cache.write;
  }

  for (const override of rawOutput.overrides ?? []) {
    if (!evalWhen(override.when, facts)) continue;
    if (override.price !== undefined) outputPrice = override.price;
  }

  const prices: ResolvedPrices = {
    inputPerM: inputPrice,
    cachedReadPerM: isPriceNumber(cacheRead) ? cacheRead : inputPrice,
    cacheWritePerM: resolveCacheWrite(cacheWrite, inputPrice),
    outputPerM: outputPrice,
  };

  for (const multiplier of cost.multipliers ?? []) {
    if (evalWhen(multiplier.when, facts)) {
      applyFactor(prices, multiplier.factor);
    }
  }

  return prices;
}
