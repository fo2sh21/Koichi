import { createOpenAICompatProvider } from "../providers/openai-compat.ts";
import { OPENCODE_GO, resolveBaseUrlEnv, type DialectProfile } from "../providers/profiles.ts";
import type { Provider } from "../providers/types.ts";
import type { ProviderConfig } from "../config/operator.ts";

export function liveModel(providers?: Readonly<Record<string, ProviderConfig>>): { provider?: Provider; profile?: DialectProfile; model?: string } {
  const cfg = providers?.["opencode-go"] ?? {};
  const apiKey = process.env.OPENCODE_GO_API_KEY || cfg.apiKey;
  if (!apiKey) return {};
  const baseUrl = resolveBaseUrlEnv() ?? cfg.baseUrl;
  const model = process.env.OPENCODE_GO_MODEL || cfg.model;
  return {
    provider: createOpenAICompatProvider(OPENCODE_GO, { apiKey, ...(baseUrl ? { baseUrl } : {}), random: Math.random, nowMs: Date.now }),
    profile: OPENCODE_GO,
    ...(model ? { model } : {}),
  };
}
