import type { ProviderConfig, QuotaConfig } from "../config/operator.ts";
import type { QuotaGate, QuotaSource } from "../providers/quota-types.ts";
import { profileFor } from "./provider-registry.ts";
import { readDeepSeekBalance } from "./quota/deepseek.ts";
import { readGoQuota } from "./quota/opencode-go.ts";
import { readOpenRouterQuota } from "./quota/openrouter.ts";

const DEFAULT_STOP_AT_PERCENT = 95;
const DEFAULT_MIN_BALANCE = 0;
const DEFAULT_EVERY_TURNS = 10;

const QUOTA_API_KEY_ENV: Readonly<Record<string, string>> = {
  "opencode-go": "OPENCODE_GO_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
};

export function quotaChain(fallback: readonly string[] = []): string[] {
  return [
    "opencode-go",
    ...fallback.map((spec) => {
      const slash = spec.indexOf("/");
      return slash === -1 ? spec : spec.slice(0, slash);
    }),
  ];
}

export function resolveProviderApiKey(
  providerName: string,
  providers?: Readonly<Record<string, ProviderConfig>>,
): string | undefined {
  const cfg = providers && Object.hasOwn(providers, providerName) ? providers[providerName] : undefined;
  const knownEnv = Object.hasOwn(QUOTA_API_KEY_ENV, providerName) ? QUOTA_API_KEY_ENV[providerName] : undefined;
  const envName = knownEnv ?? profileFor(providerName, cfg).apiKeyEnv;
  return (envName ? process.env[envName] : undefined) || cfg?.apiKey || undefined;
}

function buildSource(providerName: string, apiKey: string): QuotaSource | undefined {
  if (providerName === "opencode-go") {
    return {
      provider: providerName,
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
  if (providerName === "deepseek") {
    return {
      provider: providerName,
      read: () =>
        readDeepSeekBalance({
          fetch: globalThis.fetch,
          apiKey,
          nowMs: Date.now,
        }),
    };
  }
  if (providerName === "openrouter") {
    return {
      provider: providerName,
      read: () =>
        readOpenRouterQuota({
          fetch: globalThis.fetch,
          apiKey,
          nowMs: Date.now,
        }),
    };
  }
  return undefined;
}

export function buildQuotaGate(
  chain: readonly string[],
  providers?: Readonly<Record<string, ProviderConfig>>,
  cfg?: QuotaConfig,
): QuotaGate | undefined {
  if (cfg?.enabled === false) {
    return undefined;
  }
  const sources: QuotaSource[] = [];
  const seen = new Set<string>();
  for (const name of chain) {
    if (seen.has(name)) continue;
    seen.add(name);
    if (!Object.hasOwn(QUOTA_API_KEY_ENV, name)) continue;
    const apiKey = resolveProviderApiKey(name, providers);
    if (!apiKey) continue;
    const source = buildSource(name, apiKey);
    if (source) sources.push(source);
  }
  if (sources.length === 0) {
    return undefined;
  }
  return {
    sources,
    chain: [...chain],
    stopAtPercent: cfg?.stopAtPercent ?? DEFAULT_STOP_AT_PERCENT,
    minBalance: cfg?.minBalance ?? DEFAULT_MIN_BALANCE,
    everyTurns: cfg?.everyTurns ?? DEFAULT_EVERY_TURNS,
  };
}
