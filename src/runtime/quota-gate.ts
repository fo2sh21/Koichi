import type { ProviderConfig, QuotaConfig } from "../config/operator.ts";
import type { QuotaGate } from "../providers/quota-types.ts";
import { profileFor } from "./provider-registry.ts";
import { readGoQuota } from "./quota/opencode-go.ts";

const DEFAULT_STOP_AT_PERCENT = 95;
const DEFAULT_EVERY_TURNS = 10;

export function resolveProviderApiKey(
  providerName: string,
  providers?: Readonly<Record<string, ProviderConfig>>,
): string | undefined {
  const cfg = providers && Object.hasOwn(providers, providerName) ? providers[providerName] : undefined;
  const profile = profileFor(providerName, cfg);
  return (profile.apiKeyEnv ? process.env[profile.apiKeyEnv] : undefined) || cfg?.apiKey || undefined;
}

export function buildQuotaGate(
  providerName: string,
  apiKey: string | undefined,
  cfg?: QuotaConfig,
): QuotaGate | undefined {
  if (providerName !== "opencode-go" || !apiKey || cfg?.enabled === false) {
    return undefined;
  }
  return {
    stopAtPercent: cfg?.stopAtPercent ?? DEFAULT_STOP_AT_PERCENT,
    everyTurns: cfg?.everyTurns ?? DEFAULT_EVERY_TURNS,
    read: () => {
      const orgId = process.env.OPENCODE_ORG_ID || undefined;
      return readGoQuota({
        fetch: globalThis.fetch,
        apiKey,
        ...(orgId ? { orgId } : {}),
        nowMs: Date.now,
      });
    },
  };
}
