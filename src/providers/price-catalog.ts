import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isCompiled } from "../runtime/compiled.ts";

const EMBEDDED_SNAPSHOT_PATH: string | null = isCompiled()
  ? (await import("./price-embed.ts")).EMBEDDED_SNAPSHOT_PATH
  : null;

export const DEFAULT_PRICE_CATALOG_URL = "https://models.dev/experimental/v2.0/api.json?type=chat";
export const DEFAULT_PRICE_TTL_MS = 6 * 60 * 60 * 1000;
export const DEFAULT_PRICE_TIMEOUT_MS = 10_000;

export interface PriceCacheTiers {
  readonly read?: number;
  readonly write?: number | Readonly<Record<string, number>>;
}

export interface PriceInputOverride {
  readonly when: unknown;
  readonly price?: number;
  readonly cache?: PriceCacheTiers;
}

export interface PriceOutputOverride {
  readonly when: unknown;
  readonly price?: number;
}

export interface PriceMultiplier {
  readonly when: unknown;
  readonly factor: number | Readonly<Record<string, unknown>>;
}

export interface Cost {
  readonly text: {
    readonly input: {
      readonly price: number;
      readonly cache?: PriceCacheTiers;
      readonly overrides?: readonly PriceInputOverride[];
    };
    readonly output: {
      readonly price: number;
      readonly overrides?: readonly PriceOutputOverride[];
    };
  };
  readonly multipliers?: readonly PriceMultiplier[];
}

export interface ModelLimits {
  readonly context: number;
  readonly output?: number;
}

export interface ProviderPriceCatalog {
  readonly models: Record<string, { readonly cost: Cost; readonly limit?: ModelLimits }>;
}

export type PriceCatalog = Record<string, ProviderPriceCatalog>;

export interface LoadPriceCatalogDeps {
  stateDir: string;
  fetch?: typeof fetch;
  nowMs?: () => number;
  readFile?: (path: string) => string | null | undefined;
  writeFile?: (path: string, content: string) => void | Promise<void>;
  fetchEnabled: boolean;
  url?: string;
  ttlMs?: number;
  timeoutMs?: number;
  warn?: (message: string) => void;
}

export interface LoadedPriceCatalog {
  readonly catalog: PriceCatalog;
  source: "snapshot" | "cache" | "fetched";
  fetchedAtMs?: number;
  refresh(): Promise<void>;
}

interface CachedPriceFile {
  fetchedAtMs: number;
  etag?: string;
  body: PriceCatalog;
}

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SNAPSHOT_PATH = EMBEDDED_SNAPSHOT_PATH ?? fileURLToPath(new URL("./price-snapshot.json", import.meta.url));
let cachedSnapshot: PriceCatalog | null = null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPriceNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function parseOptional<T>(raw: unknown, parse: (v: unknown) => T | null): T | undefined | null {
  return raw === undefined ? undefined : parse(raw);
}

function parseWriteTiers(raw: unknown): number | Readonly<Record<string, number>> | null {
  if (isPriceNumber(raw)) return raw;
  if (!isRecord(raw)) return null;
  const tiers: Record<string, number> = {};
  for (const key of Object.keys(raw)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const val = raw[key];
    if (!isPriceNumber(val)) return null;
    tiers[key] = val;
  }
  return tiers;
}

function parseCache(raw: unknown): PriceCacheTiers | null {
  if (!isRecord(raw)) return null;
  const read = parseOptional(raw.read, (v) => (isPriceNumber(v) ? v : null));
  const write = parseOptional(raw.write, parseWriteTiers);
  if (read === null || write === null) return null;
  return { ...(read !== undefined ? { read } : {}), ...(write !== undefined ? { write } : {}) };
}

function parseOverrides(raw: unknown, allowCache: true): readonly PriceInputOverride[] | null;
function parseOverrides(raw: unknown, allowCache: false): readonly PriceOutputOverride[] | null;
function parseOverrides(raw: unknown, allowCache: boolean): readonly PriceInputOverride[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PriceInputOverride[] = [];
  for (const item of raw) {
    if (!isRecord(item) || item.when === undefined) return null;
    const price = parseOptional(item.price, (v) => (isPriceNumber(v) ? v : null));
    if (price === null) return null;
    const cache = allowCache ? parseOptional(item.cache, parseCache) : undefined;
    if (cache === null) return null;
    out.push({
      when: item.when,
      ...(price !== undefined ? { price } : {}),
      ...(cache !== undefined ? { cache } : {}),
    });
  }
  return out;
}

function parseMultipliers(raw: unknown): readonly PriceMultiplier[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PriceMultiplier[] = [];
  for (const item of raw) {
    if (!isRecord(item) || item.when === undefined) return null;
    const factor = item.factor;
    if (typeof factor === "number") {
      if (!Number.isFinite(factor)) return null;
    } else if (!isRecord(factor)) {
      return null;
    }
    out.push({ when: item.when, factor });
  }
  return out;
}

const posInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;

function parseLimit(raw: unknown): ModelLimits | null {
  if (!isRecord(raw) || !posInt(raw.context)) return null;
  return posInt(raw.output) ? { context: raw.context, output: raw.output } : { context: raw.context };
}

function parseCost(raw: unknown): Cost | null {
  if (!isRecord(raw) || !isRecord(raw.text)) return null;
  const rawInput = raw.text.input;
  const rawOutput = raw.text.output;
  if (!isRecord(rawInput) || !isRecord(rawOutput)) return null;
  if (!isPriceNumber(rawInput.price) || !isPriceNumber(rawOutput.price)) return null;

  const cache = parseOptional(rawInput.cache, parseCache);
  const inputOverrides = parseOptional(rawInput.overrides, (v) => parseOverrides(v, true));
  const outputOverrides = parseOptional(rawOutput.overrides, (v) => parseOverrides(v, false));
  const multipliers = parseOptional(raw.multipliers, parseMultipliers);
  if (cache === null || inputOverrides === null || outputOverrides === null || multipliers === null) return null;

  return {
    text: {
      input: {
        price: rawInput.price,
        ...(cache !== undefined ? { cache } : {}),
        ...(inputOverrides !== undefined ? { overrides: inputOverrides } : {}),
      },
      output: {
        price: rawOutput.price,
        ...(outputOverrides !== undefined ? { overrides: outputOverrides } : {}),
      },
    },
    ...(multipliers !== undefined ? { multipliers } : {}),
  };
}

export function parsePriceCatalog(json: unknown): PriceCatalog | null {
  if (!isRecord(json)) return null;
  const catalog: PriceCatalog = {};
  let modelCount = 0;

  for (const providerId of Object.keys(json)) {
    if (UNSAFE_KEYS.has(providerId)) continue;
    const rawProvider = json[providerId];
    if (!isRecord(rawProvider) || !isRecord(rawProvider.models)) continue;
    const models: ProviderPriceCatalog["models"] = {};
    let providerCount = 0;
    for (const modelId of Object.keys(rawProvider.models)) {
      if (UNSAFE_KEYS.has(modelId)) continue;
      const rawModel = rawProvider.models[modelId];
      if (!isRecord(rawModel)) continue;
      const cost = parseCost(rawModel.cost);
      if (!cost) continue;
      const limit = parseLimit(rawModel.limit);
      models[modelId] = limit ? { cost, limit } : { cost };
      providerCount++;
      modelCount++;
    }
    if (providerCount > 0) catalog[providerId] = { models };
  }

  return modelCount > 0 ? catalog : null;
}

export function lookupCost(catalog: PriceCatalog, providerId: string, modelId: string): Cost | undefined {
  if (!Object.hasOwn(catalog, providerId)) return undefined;
  const models = catalog[providerId]?.models;
  if (!models || !Object.hasOwn(models, modelId)) return undefined;
  return models[modelId]?.cost;
}

// Caches written before limits were parsed hold none, and a 304 refresh keeps that body, so fall back to the bundled snapshot.
export function lookupLimitsOrBundled(catalog: PriceCatalog, providerId: string, modelId: string): ModelLimits | undefined {
  return lookupLimits(catalog, providerId, modelId) ?? lookupLimits(loadBundledSnapshot(), providerId, modelId);
}

export function lookupLimits(catalog: PriceCatalog, providerId: string, modelId: string): ModelLimits | undefined {
  if (!Object.hasOwn(catalog, providerId)) return undefined;
  const models = catalog[providerId]?.models;
  if (!models || !Object.hasOwn(models, modelId)) return undefined;
  return models[modelId]?.limit;
}

function loadBundledSnapshot(): PriceCatalog {
  if (!cachedSnapshot) {
    const raw = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")) as unknown;
    cachedSnapshot = parsePriceCatalog(raw) ?? {};
  }
  return { ...cachedSnapshot };
}

function readCachedFile(readFile: (path: string) => string | null | undefined, cachePath: string): CachedPriceFile | null {
  let text: string | null | undefined;
  try {
    text = readFile(cachePath);
  } catch {
    return null;
  }
  if (typeof text !== "string" || !text) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.fetchedAtMs !== "number" || !Number.isFinite(parsed.fetchedAtMs)) return null;
  const body = parsePriceCatalog(parsed.body);
  if (!body) return null;
  const etag = typeof parsed.etag === "string" && parsed.etag.length > 0 ? parsed.etag : undefined;
  return { fetchedAtMs: parsed.fetchedAtMs, ...(etag !== undefined ? { etag } : {}), body };
}

function replaceCatalogInPlace(target: PriceCatalog, next: PriceCatalog): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(next, key)) delete target[key];
  }
  for (const key of Object.keys(next)) {
    target[key] = next[key]!;
  }
}

function defaultWriteFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

export function loadPriceCatalog(deps: LoadPriceCatalogDeps): LoadedPriceCatalog {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const readFile = deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  const writeFile = deps.writeFile ?? defaultWriteFile;
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const url = deps.url ?? DEFAULT_PRICE_CATALOG_URL;
  const ttlMs = deps.ttlMs ?? DEFAULT_PRICE_TTL_MS;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_PRICE_TIMEOUT_MS;
  const cachePath = join(deps.stateDir, "prices", "models-dev.json");

  const cached = readCachedFile(readFile, cachePath);
  const catalog: PriceCatalog = cached ? cached.body : loadBundledSnapshot();
  let currentEtag = cached?.etag;

  const state: LoadedPriceCatalog = {
    catalog,
    source: cached ? "cache" : "snapshot",
    ...(cached ? { fetchedAtMs: cached.fetchedAtMs } : {}),
    refresh: () => runRefresh(),
  };

  let inFlight: Promise<void> | null = null;

  async function writeCacheSafely(fetchedAtMs: number, etag: string | undefined, body: PriceCatalog): Promise<void> {
    try {
      await writeFile(cachePath, JSON.stringify({ fetchedAtMs, ...(etag !== undefined ? { etag } : {}), body }));
    } catch {
      warn("price catalog cache write failed");
    }
  }

  async function executeRefresh(): Promise<void> {
    const controller = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error("timeout"));
      }, timeoutMs);
    });
    const headers: Record<string, string> = currentEtag !== undefined ? { "If-None-Match": currentEtag } : {};

    try {
      let res: Response;
      try {
        res = await Promise.race([fetchImpl(url, { method: "GET", headers, signal: controller.signal }), timeoutPromise]);
      } catch {
        warn(timedOut || controller.signal.aborted ? "price catalog fetch failed: timeout" : "price catalog fetch failed: network");
        return;
      }

      if (res.status === 304) {
        const now = nowMs();
        const nextEtag = res.headers?.get("etag") ?? currentEtag;
        currentEtag = nextEtag;
        state.fetchedAtMs = now;
        await writeCacheSafely(now, nextEtag, catalog);
        return;
      }

      if (res.status !== 200) {
        warn(`price catalog fetch failed: status ${res.status}`);
        return;
      }

      let rawJson: unknown;
      try {
        rawJson = await Promise.race([res.json(), timeoutPromise]);
      } catch {
        warn(timedOut || controller.signal.aborted ? "price catalog fetch failed: timeout" : "price catalog fetch failed: malformed");
        return;
      }

      const parsed = parsePriceCatalog(rawJson);
      if (!parsed) {
        warn("price catalog fetch failed: malformed");
        return;
      }

      const now = nowMs();
      const nextEtag = res.headers?.get("etag") ?? undefined;
      replaceCatalogInPlace(catalog, parsed);
      currentEtag = nextEtag;
      state.source = "fetched";
      state.fetchedAtMs = now;
      await writeCacheSafely(now, nextEtag, parsed);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function runRefresh(): Promise<void> {
    if (!deps.fetchEnabled) return Promise.resolve();
    if (!inFlight) {
      inFlight = executeRefresh().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  }

  if (deps.fetchEnabled && (!cached || nowMs() - cached.fetchedAtMs >= ttlMs)) {
    void runRefresh();
  }

  return state;
}
