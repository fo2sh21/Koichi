import type { PricingConfig, ProviderConfig } from "../config/operator.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import type { FallbackEntry } from "../providers/fallback.ts";
import { createOpenAICompatProvider } from "../providers/openai-compat.ts";
import { loadPriceCatalog, type LoadedPriceCatalog } from "../providers/price-catalog.ts";
import type { PriceCatalogSource } from "../providers/pricing.ts";
import { DEEPSEEK, OPENCODE_GO, localProfile, resolveBaseUrlEnv, type DialectProfile } from "../providers/profiles.ts";
import type { Provider } from "../providers/types.ts";

type Providers = Readonly<Record<string, ProviderConfig>> | undefined;

const BUILT_IN: Readonly<Record<string, DialectProfile>> = { "opencode-go": OPENCODE_GO, deepseek: DEEPSEEK };

export interface ProviderPricingOptions {
  catalog?: PriceCatalogSource;
  pricing?: PricingConfig;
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
  const writeErr = opts.writeErr ?? ((line: string) => console.error(line));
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

export function profileFor(name: string, cfg: ProviderConfig | undefined): DialectProfile {
  const builtIn = Object.hasOwn(BUILT_IN, name) ? BUILT_IN[name] : undefined;
  if (builtIn) return builtIn;
  if (!cfg) throw new Error(`unknown provider "${name}": not built in and not defined under providers`);
  if (!cfg.baseUrl) throw new Error(`provider "${name}" needs a baseUrl`);
  if (cfg.dialect === undefined) return localProfile(cfg.baseUrl, { id: name });
  const base = Object.hasOwn(BUILT_IN, cfg.dialect) ? BUILT_IN[cfg.dialect] : undefined;
  if (!base) throw new Error(`provider "${name}": unknown dialect "${cfg.dialect}"`);
  return {
    id: name,
    baseUrl: cfg.baseUrl,
    keyRequired: base.keyRequired,
    maxTokensField: base.maxTokensField,
    streaming: base.streaming,
    streamingToolCalls: base.streamingToolCalls,
    passBack: base.passBack,
    includeUsage: base.includeUsage,
    ...(base.cachedInsideInput !== undefined ? { cachedInsideInput: base.cachedInsideInput } : {}),
    ...(base.reportsPrice !== undefined ? { reportsPrice: base.reportsPrice } : {}),
  };
}

export function resolveNamedProvider(
  name: string,
  providers: Providers,
  pricingOpts?: ProviderPricingOptions,
): NamedProvider | null {
  const cfg = providers && Object.hasOwn(providers, name) ? providers[name] : undefined;
  const profile = profileFor(name, cfg);
  const apiKey = (profile.apiKeyEnv ? process.env[profile.apiKeyEnv] : undefined) || cfg?.apiKey;
  if (profile.keyRequired && !apiKey) return null;
  const baseUrl = (name === "opencode-go" ? resolveBaseUrlEnv() : undefined) ?? cfg?.baseUrl;
  const model = (name === "opencode-go" ? process.env.OPENCODE_GO_MODEL : undefined) || cfg?.model;
  const catalog = pricingOpts?.catalog ?? loadPriceCatalog({ stateDir: defaultStateDir(), fetchEnabled: false });
  return {
    provider: createOpenAICompatProvider(profile, {
      ...(apiKey ? { apiKey } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      env: {},
      random: Math.random,
      nowMs: Date.now,
      catalog,
      ...(pricingOpts?.pricing ? { pricing: pricingOpts.pricing } : {}),
    }),
    profile,
    ...(model ? { model } : {}),
  };
}

function splitSpec(spec: string): { name: string; model?: string } {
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
  const catalog = pricingOpts?.catalog ?? loadPriceCatalog({ stateDir: defaultStateDir(), fetchEnabled: false });
  const opts: ProviderPricingOptions = { ...pricingOpts, catalog };
  return specs.map((spec) => {
    const { name, model: pinned } = splitSpec(spec);
    const named = resolveNamedProvider(name, providers, opts);
    if (!named) {
      const env = profileFor(name, providers?.[name]).apiKeyEnv;
      throw new Error(`fallback "${name}" has no API key: set ${env ? `${env} or ` : ""}providers.${name}.apiKey`);
    }
    const model = pinned ?? named.model ?? named.profile.defaultModel;
    if (!model) throw new Error(`fallback "${spec}" needs a model: write "${name}/<model>" or set providers.${name}.model`);
    return { provider: named.provider, model };
  });
}
