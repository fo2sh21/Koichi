import { isRecord } from "./tool-helpers.ts";

const FILLER_WORDS = [
  "alpha",
  "bravo",
  "charlie",
  "delta",
  "echo",
  "foxtrot",
  "golf",
  "hotel",
  "india",
  "juliet",
  "kilo",
  "lima",
  "mike",
  "november",
  "oscar",
  "papa",
  "quebec",
  "romeo",
  "sierra",
  "tango",
  "uniform",
  "victor",
  "whiskey",
  "xray",
  "yankee",
  "zulu",
  "amber",
  "beacon",
  "cedar",
  "drift",
  "ember",
  "frost",
] as const;

export const CACHED_TOKEN_PATHS = [
  "usage.opencode.tokens.cache_read",
  "usage.prompt_tokens_details.cached_tokens",
  "usage.prompt_cache_hit_tokens",
  "usage.cached_tokens",
  "usage.cache_read_input_tokens",
  "timings.cache_n",
] as const;

export function buildWordFiller(targetChars: number): string {
  if (targetChars <= 0) return "";
  const parts: string[] = [];
  let len = 0;
  let idx = 0;
  while (len < targetChars) {
    const word = FILLER_WORDS[idx % FILLER_WORDS.length]!;
    const added = parts.length === 0 ? word.length : word.length + 1;
    parts.push(word);
    len += added;
    idx++;
  }
  return parts.join(" ");
}

export function nonNegNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function readNumericPath(root: unknown, dottedPath: string): number | undefined {
  let cur: unknown = root;
  for (const part of dottedPath.split(".")) {
    if (!isRecord(cur)) return undefined;
    cur = cur[part];
  }
  return nonNegNum(cur);
}

export function extractCachedField(
  root: unknown,
  preferredPath?: string,
): { path: string; value: number } | null {
  if (preferredPath) {
    const v = readNumericPath(root, preferredPath);
    if (v !== undefined) return { path: preferredPath, value: v };
  }
  for (const path of CACHED_TOKEN_PATHS) {
    const v = readNumericPath(root, path);
    if (v !== undefined) return { path, value: v };
  }
  return null;
}

export function extractUsageTokens(root: unknown): {
  hasUsage: boolean;
  promptTokens?: number;
  completionTokens?: number;
} {
  if (!isRecord(root) || !isRecord(root.usage)) {
    return { hasUsage: false };
  }
  const promptTokens = nonNegNum(root.usage.prompt_tokens);
  const completionTokens = nonNegNum(root.usage.completion_tokens);
  return {
    hasUsage: Object.keys(root.usage).length > 0,
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(completionTokens !== undefined ? { completionTokens } : {}),
  };
}

export function detectReasoningField(msgOrDelta: unknown): "reasoning_content" | "reasoning" | null {
  if (!isRecord(msgOrDelta)) return null;
  if (typeof msgOrDelta.reasoning_content === "string" && msgOrDelta.reasoning_content.length > 0) {
    return "reasoning_content";
  }
  if (typeof msgOrDelta.reasoning === "string" && msgOrDelta.reasoning.length > 0) {
    return "reasoning";
  }
  return null;
}
