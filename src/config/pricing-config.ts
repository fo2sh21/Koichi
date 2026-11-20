export interface PricingModelConfig {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface PricingConfig {
  fetch?: boolean;
  url?: string;
  models?: Record<string, PricingModelConfig>;
  providers?: Record<string, string>;
}

export const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

function parsePriceNumber(path: string, keyPath: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`operator config ${path}: ${keyPath} must be a finite number >= 0`);
  }
  return value;
}

function parsePricingModels(path: string, raw: unknown, warnings: string[]): Record<string, PricingModelConfig> {
  if (!isPlainObject(raw)) {
    throw new Error(`operator config ${path}: pricing.models must be an object`);
  }
  const models: Record<string, PricingModelConfig> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (UNSAFE_KEYS.has(key)) {
      throw new Error(`operator config ${path}: pricing.models.${key} is not allowed`);
    }
    const slash = key.indexOf("/");
    if (slash <= 0 || slash === key.length - 1) {
      throw new Error(`operator config ${path}: pricing.models.${key} key must be "<provider>/<model>"`);
    }
    if (!isPlainObject(entry)) {
      throw new Error(`operator config ${path}: pricing.models.${key} must be an object`);
    }
    let input: number | undefined;
    let output: number | undefined;
    const stored: Partial<PricingModelConfig> = {};
    for (const [field, fieldValue] of Object.entries(entry)) {
      if (field === "input") {
        input = parsePriceNumber(path, `pricing.models.${key}.input`, fieldValue);
        stored.input = input;
      } else if (field === "output") {
        output = parsePriceNumber(path, `pricing.models.${key}.output`, fieldValue);
        stored.output = output;
      } else if (field === "cacheRead") {
        stored.cacheRead = parsePriceNumber(path, `pricing.models.${key}.cacheRead`, fieldValue);
      } else if (field === "cacheWrite") {
        stored.cacheWrite = parsePriceNumber(path, `pricing.models.${key}.cacheWrite`, fieldValue);
      } else {
        warnings.push(`operator config ${path}: unknown key "pricing.models.${key}.${field}" ignored`);
      }
    }
    if (input === undefined || output === undefined) {
      throw new Error(`operator config ${path}: pricing.models.${key} requires input and output`);
    }
    models[key] = stored as PricingModelConfig;
  }
  return models;
}

function parsePricingProviders(path: string, raw: unknown): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw new Error(`operator config ${path}: pricing.providers must be an object`);
  }
  const providers: Record<string, string> = {};
  for (const [name, target] of Object.entries(raw)) {
    if (UNSAFE_KEYS.has(name)) {
      throw new Error(`operator config ${path}: pricing.providers.${name} is not allowed`);
    }
    if (typeof target !== "string" || target.trim().length === 0) {
      throw new Error(`operator config ${path}: pricing.providers.${name} must be a non-empty string`);
    }
    providers[name] = target;
  }
  return providers;
}

export function parsePricingConfig(path: string, raw: unknown, warnings: string[]): PricingConfig {
  if (!isPlainObject(raw)) {
    throw new Error(`operator config ${path}: pricing must be an object`);
  }
  const stored: PricingConfig = {};
  for (const [field, fieldValue] of Object.entries(raw)) {
    if (field === "fetch") {
      if (typeof fieldValue !== "boolean") {
        throw new Error(`operator config ${path}: pricing.fetch must be a boolean`);
      }
      stored.fetch = fieldValue;
    } else if (field === "url") {
      if (typeof fieldValue !== "string" || fieldValue.trim().length === 0) {
        throw new Error(`operator config ${path}: pricing.url must be a non-empty string`);
      }
      stored.url = fieldValue;
    } else if (field === "models") {
      stored.models = parsePricingModels(path, fieldValue, warnings);
    } else if (field === "providers") {
      stored.providers = parsePricingProviders(path, fieldValue);
    } else {
      warnings.push(`operator config ${path}: unknown key "pricing.${field}" ignored`);
    }
  }
  return stored;
}

function copySafeEntries<T>(
  dst: Record<string, T>,
  src: Record<string, T> | undefined,
  mergeEntry?: (prev: T | undefined, next: T) => T,
): void {
  if (!src) return;
  for (const [key, val] of Object.entries(src)) {
    if (UNSAFE_KEYS.has(key)) continue;
    dst[key] = mergeEntry ? mergeEntry(dst[key], val) : val;
  }
}

export function mergePricingConfig(base: PricingConfig | undefined, layer: PricingConfig): PricingConfig {
  let models = base?.models;
  if (layer.models !== undefined) {
    const nextModels: Record<string, PricingModelConfig> = {};
    copySafeEntries(nextModels, models);
    copySafeEntries(nextModels, layer.models, (prev, next) => ({ ...prev, ...next }));
    models = nextModels;
  }
  let providers = base?.providers;
  if (layer.providers !== undefined) {
    const nextProviders: Record<string, string> = {};
    copySafeEntries(nextProviders, providers);
    copySafeEntries(nextProviders, layer.providers);
    providers = nextProviders;
  }
  return {
    ...base,
    ...layer,
    ...(models !== undefined ? { models } : {}),
    ...(providers !== undefined ? { providers } : {}),
  };
}
