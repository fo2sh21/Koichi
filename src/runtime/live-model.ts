import type { ProviderConfig } from "../config/operator.ts";
import { createFallbackProvider } from "../providers/fallback.ts";
import type { DialectProfile } from "../providers/profiles.ts";
import type { Provider } from "../providers/types.ts";
import { checkFallbackNames, fallbackEntries, resolveNamedProvider, type ProviderPricingOptions } from "./provider-registry.ts";

export function liveModel(
  providers?: Readonly<Record<string, ProviderConfig>>,
  fallback: readonly string[] = [],
  pricingOpts?: ProviderPricingOptions,
): { provider?: Provider; profile?: DialectProfile; model?: string } {
  checkFallbackNames(fallback, providers);
  const primary = resolveNamedProvider("opencode-go", providers, pricingOpts);
  if (!primary) return {};
  if (fallback.length === 0) return primary;
  return {
    ...primary,
    provider: createFallbackProvider([{ provider: primary.provider }, ...fallbackEntries(fallback, providers, pricingOpts)]),
  };
}
