import { readCalibratedProfile } from "../calibrate/profile-store.ts";
import type { CalibratedFields } from "../calibrate/types.ts";
import type { PricingConfig, ProviderConfig } from "../config/operator.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import type { FallbackEntry } from "../providers/fallback.ts";
import { createAnthropicProvider } from "../providers/anthropic.ts";
import { createOpenAICompatProvider } from "../providers/openai-compat.ts";
import { loadPriceCatalog, lookupLimitsOrBundled, type LoadedPriceCatalog } from "../providers/price-catalog.ts";
import { DEFAULT_SOFT_WINDOW, isValidSoftWindow, windowFromLimits } from "../context/governor.ts";
import type { PriceCatalogSource } from "../providers/pricing.ts";
import { ANTHROPIC, DEEPSEEK, OPENCODE_GO, localProfile, resolveBaseUrlEnv, type DialectProfile } from "../providers/profiles.ts";
import { sanitizeCliText } from "./cli-sanitize.ts";
import type { Provider } from "../providers/types.ts";

type Providers = Readonly<Record<string, ProviderConfig>> | undefined;

export const BUILT_IN: Readonly<Record<string, DialectProfile>> = { "opencode-go": OPENCODE_GO, deepseek: DEEPSEEK, anthropic: ANTHROPIC };

export interface ProviderPricingOptions {
  catalog?: PriceCatalogSource;
  pricing?: PricingConfig;
  stateDir?: string;
  writeErr?: (line: string) => void;
  model?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  random?: () => number;
  softWindow?: number;
}

export interface RegistryPriceCatalogOptions {
  stateDir: string;
  pricing?: PricingConfig;
  fetch?: typeof fetch;
  nowMs?: () => number;
  writeErr?: (line: string) => void;
  forceRefresh?: boolean;
  onFetchFailed?: () => void;
}

export function loadRegistryPriceCatalog(opts: RegistryPriceCatalogOptions): LoadedPriceCatalog {
  const fetchEnabled = opts.forceRefresh
    ? true
    : opts.pricing?.fetch !== false && process.env.HARNESS_DISABLE_PRICE_FETCH !== "1";
  const rawWriteErr = opts.writeErr ?? ((line: string) => console.error(line));
  const writeErr = (line: string): void => rawWriteErr(sanitizeCliText(line));
  let loaded: LoadedPriceCatalog | undefined;
  loaded = loadPriceCatalog({
    stateDir: opts.stateDir,
    fetch: opts.fetch ?? globalThis.fetch,
    fetchEnabled,
    ...(opts.pricing?.url !== undefined ? { url: opts.pricing.url } : {}),
    ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
    warn: (reason) => {
      if (reason.startsWith("price catalog fetch failed")) opts.onFetchFailed?.();
      const source = loaded?.source ?? "snapshot";
      writeErr(`pricing: ${reason}; using ${source} prices`);
    },
  });
  return loaded;
}

export interface NamedProvider {
  provider: Provider;
  profile: DialectProfile;
  model?: string;
}

function configOverrides(cfg: ProviderConfig | undefined): Partial<DialectProfile> {
  const out: Partial<DialectProfile> = {};
  if (cfg?.imageInput !== undefined) out.imageInput = cfg.imageInput;
  if (cfg?.effort !== undefined) out.effort = cfg.effort;
  if (cfg?.maxOutputTokens !== undefined) out.maxOutputTokens = cfg.maxOutputTokens;
  return out;
}

function withWindow(profile: DialectProfile, effectiveWindow: number | undefined): DialectProfile {
  if (effectiveWindow === undefined) return profile;
  return { ...profile, governor: { ...profile.governor, effectiveWindow } };
}

function withCatalogWindow(profile: DialectProfile, catalog: PriceCatalogSource, catalogProvider: string, model: string | undefined): DialectProfile {
  if (profile.governor?.effectiveWindow !== undefined || model === undefined) return profile;
  const limit = lookupLimitsOrBundled(catalog.catalog, catalogProvider, model);
  return limit ? withWindow(profile, windowFromLimits(limit, profile.maxOutputTokens)) : profile;
}

function withSoftWindow(profile: DialectProfile, configured: number | undefined): DialectProfile {
  const candidate = configured ?? profile.governor?.softWindow;
  const softWindow = candidate !== undefined && isValidSoftWindow(candidate) ? candidate : DEFAULT_SOFT_WINDOW;
  return { ...profile, governor: { ...profile.governor, softWindow } };
}

export function profileFor(name: string, cfg: ProviderConfig | undefined): DialectProfile {
  const builtIn = Object.hasOwn(BUILT_IN, name) ? BUILT_IN[name] : undefined;
  const overrides = configOverrides(cfg);
  if (builtIn) {
    return withWindow(Object.keys(overrides).length > 0 ? { ...builtIn, ...overrides } : builtIn, cfg?.effectiveWindow);
  }
  if (!cfg) throw new Error(`unknown provider "${name}": not built in and not defined under providers`);
  if (!cfg.baseUrl) throw new Error(`provider "${name}" needs a baseUrl`);
  if (cfg.dialect === undefined) {
    return withWindow(localProfile(cfg.baseUrl, { id: name, ...overrides }), cfg.effectiveWindow);
  }
  const base = Object.hasOwn(BUILT_IN, cfg.dialect) ? BUILT_IN[cfg.dialect] : undefined;
  if (!base) throw new Error(`provider "${name}": unknown dialect "${cfg.dialect}"`);
  const { id: _id, baseUrl: _baseUrl, defaultModel: _defaultModel, apiKeyEnv: _apiKeyEnv, ...rest } = base;
  return withWindow({ ...rest, id: name, baseUrl: cfg.baseUrl, ...overrides }, cfg.effectiveWindow);
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, "");
}

function pickCalibratedFields(raw: CalibratedFields): CalibratedFields {
  const out: CalibratedFields = {};
  if (raw.maxTokensField === "max_tokens" || raw.maxTokensField === "max_completion_tokens") {
    out.maxTokensField = raw.maxTokensField;
  }
  if (typeof raw.streaming === "boolean") out.streaming = raw.streaming;
  if (typeof raw.streamingToolCalls === "boolean") out.streamingToolCalls = raw.streamingToolCalls;
  if (typeof raw.includeUsage === "boolean") out.includeUsage = raw.includeUsage;
  if (typeof raw.cachedInsideInput === "boolean") out.cachedInsideInput = raw.cachedInsideInput;
  return out;
}

function applyCalibratedProfile(
  baseProfile: DialectProfile,
  providerName: string,
  model: string | undefined,
  resolvedBaseUrl: string,
  stateDir: string | undefined,
  writeErr: (line: string) => void,
): DialectProfile {
  if (!stateDir || !model) return baseProfile;
  const calibrated = readCalibratedProfile(stateDir, providerName, model, { warn: writeErr });
  if (!calibrated) return baseProfile;
  if (normalizeBaseUrl(calibrated.baseUrl) !== normalizeBaseUrl(resolvedBaseUrl)) {
    writeErr(
      `calibrated profile for ${providerName}/${model} skipped: baseUrl ${calibrated.baseUrl} differs from ${resolvedBaseUrl}`,
    );
    return baseProfile;
  }
  const calibratedFields = pickCalibratedFields(calibrated.fields);
  const configOverrides: Partial<DialectProfile> = {};
  writeErr(`calibrated profile for ${providerName}/${model} from ${calibrated.probedAt}`);
  return {
    ...baseProfile,
    ...calibratedFields,
    ...configOverrides,
  };
}

export function resolveNamedProvider(
  name: string,
  providers: Providers,
  pricingOpts?: ProviderPricingOptions,
): NamedProvider | null {
  const env = pricingOpts?.env ?? process.env;
  const cfg = providers && Object.hasOwn(providers, name) ? providers[name] : undefined;
  const baseProfile = profileFor(name, cfg);
  const apiKey = (baseProfile.apiKeyEnv ? env[baseProfile.apiKeyEnv] : undefined) || cfg?.apiKey;
  if (baseProfile.keyRequired && !apiKey) return null;
  const baseUrl = (name === "opencode-go" ? resolveBaseUrlEnv(env) : undefined) ?? cfg?.baseUrl;
  const model = (name === "opencode-go" ? env.OPENCODE_GO_MODEL : undefined) || cfg?.model;
  const calibrationModel = pricingOpts?.model ?? model ?? baseProfile.defaultModel;
  const resolvedBaseUrl = baseUrl ?? baseProfile.baseUrl;
  const rawWriteErr = pricingOpts?.writeErr ?? ((line: string) => console.error(line));
  const writeErr = (line: string): void => rawWriteErr(sanitizeCliText(line));
  const calibrated = applyCalibratedProfile(
    baseProfile,
    name,
    calibrationModel,
    resolvedBaseUrl,
    pricingOpts?.stateDir,
    writeErr,
  );
  const catalog = pricingOpts?.catalog ?? loadPriceCatalog({ stateDir: pricingOpts?.stateDir ?? defaultStateDir(), fetchEnabled: false });
  const priceProviders = pricingOpts?.pricing?.providers;
  const catalogProvider = priceProviders && Object.hasOwn(priceProviders, name) ? priceProviders[name]! : calibrated.id;
  const profile = withSoftWindow(withCatalogWindow(calibrated, catalog, catalogProvider, calibrationModel), cfg?.softWindow ?? pricingOpts?.softWindow);
  const providerOpts = {
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(pricingOpts?.fetchImpl ? { fetchImpl: pricingOpts.fetchImpl } : {}),
    env: {},
    random: pricingOpts?.random ?? Math.random,
    nowMs: pricingOpts?.nowMs ?? Date.now,
    catalog,
    ...(pricingOpts?.pricing ? { pricing: pricingOpts.pricing } : {}),
  };
  const provider =
    profile.wire === "anthropic" ? createAnthropicProvider(profile, providerOpts) : createOpenAICompatProvider(profile, providerOpts);
  return {
    provider,
    profile,
    ...(model ? { model } : {}),
  };
}

export function splitSpec(spec: string): { name: string; model?: string } {
  const slash = spec.indexOf("/");
  if (slash === -1) return { name: spec };
  const model = spec.slice(slash + 1);
  return { name: spec.slice(0, slash), ...(model ? { model } : {}) };
}

export function checkFallbackNames(specs: readonly string[], providers: Providers): void {
  for (const spec of specs) {
    const { name } = splitSpec(spec);
    profileFor(name, providers && Object.hasOwn(providers, name) ? providers[name] : undefined);
  }
}

export function fallbackEntries(
  specs: readonly string[],
  providers: Providers,
  pricingOpts?: ProviderPricingOptions,
): FallbackEntry[] {
  const catalog = pricingOpts?.catalog ?? loadPriceCatalog({ stateDir: pricingOpts?.stateDir ?? defaultStateDir(), fetchEnabled: false });
  const { model: _primaryModel, ...shared } = pricingOpts ?? {};
  const opts: ProviderPricingOptions = { ...shared, catalog };
  return specs.map((spec) => {
    const { name, model: pinned } = splitSpec(spec);
    const named = resolveNamedProvider(name, providers, pinned ? { ...opts, model: pinned } : opts);
    if (!named) {
      const env = profileFor(name, providers?.[name]).apiKeyEnv;
      throw new Error(`fallback "${name}" has no API key: set ${env ? `${env} or ` : ""}providers.${name}.apiKey`);
    }
    const model = pinned ?? named.model ?? named.profile.defaultModel;
    if (!model) throw new Error(`fallback "${spec}" needs a model: write "${name}/<model>" or set providers.${name}.model`);
    return { provider: named.provider, model };
  });
}
