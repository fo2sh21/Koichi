import { describe, expect, test } from "bun:test";
import { responsePromptTokens } from "../src/graph/engine/provider-turn.ts";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createOpenAICompatProvider, mapUsage } from "../src/providers/openai-compat.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import type { CompiledRequest } from "../src/providers/types.ts";

function sseResponse(chunks: unknown[]): Response {
  const bytes = new TextEncoder().encode(
    chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join(""),
  );
  return new Response(
    new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(bytes);
        ctrl.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

const req: CompiledRequest = {
  body: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true },
  toolNames: [],
};

describe("OpenCode Go usage fields", () => {
  test("streamed Go turn with cost 0 and opencode list_cost, allowance, billing_source, tokens yields all three fields", async () => {
    const provider = createOpenAICompatProvider(OPENCODE_GO, {
      apiKey: "test-key",
      fetchImpl: (async () =>
        sseResponse([
          { choices: [{ delta: { content: "ok" } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
          {
            choices: [],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 40,
              cost: 0,
              opencode: {
                list_cost: 0.00045,
                allowance: 0.00045,
                billing_source: "go",
                tokens: { input: 200, output: 40, reasoning: 12, cache_read: 1000, cache_write_5m: 0, cache_write_1h: 0 },
              },
            },
          },
          "[DONE]",
        ])) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });

    const resp = await assembleResponse(provider.send(req, new AbortController().signal), { toolNames: req.toolNames });
    expect(resp.usage).toMatchObject({
      inputTokens: 1200,
      outputTokens: 40,
      cacheReadTokens: 1000,
      cacheWriteTokens: 0,
      reasoningTokens: 12,
      providerCostUsd: 0,
      listCostUsd: 0.00045,
      allowanceUsd: 0.00045,
      billingSource: "go",
    });
  });

  test("usage without opencode billing metadata leaves listCostUsd, allowanceUsd, and billingSource absent", async () => {
    const provider = createOpenAICompatProvider(OPENCODE_GO, {
      apiKey: "test-key",
      fetchImpl: (async () =>
        sseResponse([
          { choices: [{ delta: { content: "ok" } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
          {
            choices: [],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 40,
              cost: 0,
              opencode: { tokens: { input: 200, output: 40, reasoning: 12, cache_read: 1000, cache_write_5m: 0, cache_write_1h: 0 } },
            },
          },
          "[DONE]",
        ])) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });

    const resp = await assembleResponse(provider.send(req, new AbortController().signal), { toolNames: req.toolNames });
    expect(resp.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 40,
      cacheReadTokens: 1000,
      cacheWriteTokens: 0,
      reasoningTokens: 12,
      providerCostUsd: 0,
    });
    expect("listCostUsd" in resp.usage!).toBe(false);
    expect("allowanceUsd" in resp.usage!).toBe(false);
    expect("billingSource" in resp.usage!).toBe(false);
  });

  test("mapUsage ignores invalid or non-finite opencode billing fields and accepts zero", () => {
    const invalid = mapUsage({
      prompt_tokens: 10,
      completion_tokens: 5,
      opencode: { list_cost: Number.NaN, allowance: "0.1", billing_source: "" },
    });
    expect(invalid).toEqual({ inputTokens: 10, outputTokens: 5 });

    const inf = mapUsage({
      prompt_tokens: 10,
      completion_tokens: 5,
      opencode: { list_cost: Infinity, allowance: -Infinity, billing_source: 42 },
    });
    expect(inf).toEqual({ inputTokens: 10, outputTokens: 5 });

    const zero = mapUsage({
      prompt_tokens: 10,
      completion_tokens: 5,
      opencode: { list_cost: 0, allowance: 0, billing_source: "free" },
    });
    expect(zero).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      listCostUsd: 0,
      allowanceUsd: 0,
      billingSource: "free",
    });
  });
});

describe("go-cache-usage", () => {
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

  test("promptTokens equals prompt_tokens, not prompt_tokens plus cache reads", () => {
    const usage = mapUsage(GO_USAGE)!;
    expect(usage.inputTokens).toBe(1265);
    expect(usage.cacheReadTokens).toBe(881);
    expect(GO_USAGE.opencode.tokens.input + GO_USAGE.opencode.tokens.cache_read).toBe(GO_USAGE.prompt_tokens);
    expect(responsePromptTokens(usage, OPENCODE_GO, undefined)).toBe(1265);
  });
});
