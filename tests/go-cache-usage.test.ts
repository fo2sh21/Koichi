import { describe, expect, test } from "bun:test";
import { responsePromptTokens } from "../src/graph/engine/provider-turn.ts";
import { mapUsage } from "../src/providers/openai-compat.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";

const GO_USAGE = {
  prompt_tokens: 1265,
  completion_tokens: 112,
  prompt_tokens_details: { cached_tokens: 881 },
  cost: 0,
  opencode: {
    billing_source: "go",
    list_cost: 0.00006256,
    tokens: { input: 384, output: 112, reasoning: 26, cache_read: 881, cache_write_5m: 0, cache_write_1h: 0 },
  },
};

describe("Go usage: cache reads sit inside prompt_tokens", () => {
  test("promptTokens equals prompt_tokens, not prompt_tokens plus cache reads", () => {
    const usage = mapUsage(GO_USAGE)!;
    expect(usage.inputTokens).toBe(1265);
    expect(usage.cacheReadTokens).toBe(881);
    expect(GO_USAGE.opencode.tokens.input + GO_USAGE.opencode.tokens.cache_read).toBe(GO_USAGE.prompt_tokens);
    expect(responsePromptTokens(usage, OPENCODE_GO, undefined)).toBe(1265);
  });
});
