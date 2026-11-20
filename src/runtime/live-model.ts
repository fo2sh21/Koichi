import type { ProviderConfig } from "../config/operator.ts";
import { createFallbackProvider } from "../providers/fallback.ts";
import type { DialectProfile } from "../providers/profiles.ts";
import type { Provider } from "../providers/types.ts";
import {
  checkFallbackNames,
  fallbackEntries,
  profileFor,
  resolveNamedProvider,
  splitSpec,
  type ProviderPricingOptions,
} from "./provider-registry.ts";

export function liveModel(
  providers?: Readonly<Record<string, ProviderConfig>>,
  fallback: readonly string[] = [],
  pricingOpts?: ProviderPricingOptions,
  primarySpec?: string,
): { provider?: Provider; profile?: DialectProfile; model?: string } {
  const explicit = primarySpec !== undefined;
  const { name, model: pinned } = splitSpec(primarySpec ?? "opencode-go");
  const cfg = providers && Object.hasOwn(providers, name) ? providers[name] : undefined;
  const baseProfile = profileFor(name, cfg);
  checkFallbackNames(fallback, providers);
  const primaryOpts = pinned ? { ...pricingOpts, model: pinned } : pricingOpts;
  const primary = resolveNamedProvider(name, providers, primaryOpts);
  if (!primary) {
    if (!explicit) return {};
    const env = baseProfile.apiKeyEnv;
    throw new Error(`provider "${name}" has no API key: set ${env ? `${env} or ` : ""}providers.${name}.apiKey`);
  }
  const resolved = pinned ? { ...primary, model: pinned } : primary;
  if (fallback.length === 0) return resolved;
  return {
    ...resolved,
    provider: createFallbackProvider([{ provider: primary.provider }, ...fallbackEntries(fallback, providers, pricingOpts)]),
  };
}
