import type { GovernorSettings } from "../context/governor.ts";
import type { PassBackRule } from "./types.ts";

export interface DialectProfile {
  id: string;
  baseUrl: string;
  defaultModel?: string;
  apiKeyEnv?: string;
  keyRequired: boolean;
  maxTokensField: "max_tokens" | "max_completion_tokens";
  wire?: "openai" | "anthropic";
  maxOutputTokens?: number;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  streaming: boolean;
  streamingToolCalls: boolean;
  passBack: PassBackRule;
  sessionHeader?: string;
  includeUsage: boolean;
  cachedInsideInput?: boolean;
  cacheWriteInsideInput?: boolean;
  reportsPrice?: boolean;
  imageInput?: boolean;
  instructionFiles?: "pair" | "off";
  governor?: GovernorSettings;
  editPolicy?: "exact" | "cascade";
}

export function editPolicyOf(profile: DialectProfile): "exact" | "cascade" {
  if (profile.editPolicy) return profile.editPolicy;
  return profile.keyRequired === false ? "cascade" : "exact";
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
  cachedInsideInput: true,
  instructionFiles: "off",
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
  cachedInsideInput: true,
  instructionFiles: "off",
};

export const ANTHROPIC: DialectProfile = {
  id: "anthropic",
  baseUrl: "https://api.anthropic.com/v1",
  defaultModel: "claude-opus-5-5",
  apiKeyEnv: "ANTHROPIC_API_KEY",
  keyRequired: true,
  maxTokensField: "max_tokens",
  wire: "anthropic",
  maxOutputTokens: 64000,
  streaming: true,
  streamingToolCalls: true,
  passBack: "omit-as-run",
  includeUsage: false,
  cachedInsideInput: true,
  cacheWriteInsideInput: true,
  imageInput: true,
  instructionFiles: "pair",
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

/** From the injected random source, never the run id, which can carry project names. */
export function newSessionId(random: () => number): string {
  let out = "";
  for (let i = 0; i < 32; i++) out += Math.floor(random() * 16).toString(16);
  return out;
}

let warnedDeprecatedApiBase = false;

/** OPENCODE_GO_API_BASE is a deprecated alias, honored (with a warning) only when OPENCODE_GO_BASE_URL is unset. */
export function resolveBaseUrlEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.OPENCODE_GO_BASE_URL) return env.OPENCODE_GO_BASE_URL;
  if (env.OPENCODE_GO_API_BASE) {
    if (!warnedDeprecatedApiBase) {
      warnedDeprecatedApiBase = true;
      console.warn("OPENCODE_GO_API_BASE is deprecated; use OPENCODE_GO_BASE_URL");
    }
    return env.OPENCODE_GO_API_BASE;
  }
  return undefined;
}
