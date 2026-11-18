import { createOpenAICompatProvider } from "../providers/openai-compat.ts";
import { OPENCODE_GO, resolveBaseUrlEnv, type DialectProfile } from "../providers/profiles.ts";
import type { Provider } from "../providers/types.ts";

export function liveModel(): { provider?: Provider; profile?: DialectProfile; model?: string } {
  if (!process.env.OPENCODE_GO_API_KEY) return {};
  const baseUrl = resolveBaseUrlEnv();
  return {
    provider: createOpenAICompatProvider(OPENCODE_GO, { ...(baseUrl ? { baseUrl } : {}), random: Math.random, nowMs: Date.now }),
    profile: OPENCODE_GO,
    ...(process.env.OPENCODE_GO_MODEL ? { model: process.env.OPENCODE_GO_MODEL } : {}),
  };
}
