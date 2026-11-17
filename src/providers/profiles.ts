/**
 * Dialect profiles for the one OpenAI-compatible adapter (D3): OpenCode Go, DeepSeek's own API and
 * local servers. A profile says where to send and how the dialect differs; prices live in M1.5.
 */
import type { PassBackRule } from "./types.ts";

export interface DialectProfile {
  id: string;
  baseUrl: string;
  defaultModel?: string;
  /** Env var holding the key; local servers usually need none. */
  apiKeyEnv?: string;
  keyRequired: boolean;
  maxTokensField: "max_tokens" | "max_completion_tokens";
  streaming: boolean;
  streamingToolCalls: boolean;
  passBack: PassBackRule;
  /** Header carrying the per-run session id, when the dialect routes its cache by one. */
  sessionHeader?: string;
  /** Ask for usage in the final stream chunk (stream_options.include_usage). */
  includeUsage: boolean;
}

export const OPENCODE_GO: DialectProfile = {
  id: "opencode-go",
  baseUrl: "https://opencode.ai/inference/go/openai/v1",
  defaultModel: "deepseek-v4.1-flash",
  apiKeyEnv: "OPENCODE_GO_API_KEY",
  keyRequired: true,
  maxTokensField: "max_tokens",
  streaming: true,
  streamingToolCalls: true,
  // The default model is DeepSeek: with tools present, every earlier reasoning_content goes back.
  passBack: "required",
  sessionHeader: "x-opencode-session",
  includeUsage: true,
};

export const DEEPSEEK: DialectProfile = {
  id: "deepseek",
  baseUrl: "https://api.deepseek.com/v1",
  defaultModel: "deepseek-flash",
  apiKeyEnv: "DEEPSEEK_API_KEY",
  keyRequired: true,
  maxTokensField: "max_tokens",
  streaming: true,
  streamingToolCalls: true,
  passBack: "required",
  includeUsage: true,
};

export function localProfile(baseUrl: string, overrides: Partial<DialectProfile> = {}): DialectProfile {
  return {
    id: "local",
    baseUrl,
    keyRequired: false,
    maxTokensField: "max_tokens",
    streaming: true,
    streamingToolCalls: false,
    passBack: "none",
    includeUsage: false,
    ...overrides,
  };
}

/**
 * Opaque per-run session id from the injected random source, so it is deterministic under the test
 * clock. Never derived from the run id, which can carry project names.
 */
export function newSessionId(random: () => number): string {
  let out = "";
  for (let i = 0; i < 32; i++) out += Math.floor(random() * 16).toString(16);
  return out;
}
