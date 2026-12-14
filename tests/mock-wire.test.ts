// Hand-built responses, not recordings; fetch is replaced, so nothing touches the network.
import { describe, test, expect } from "bun:test";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createOpenAICompatProvider, type OpenAICompatOptions } from "../src/providers/openai-compat.ts";
import { DEEPSEEK, localProfile, OPENCODE_GO, type DialectProfile } from "../src/providers/profiles.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { ProviderTurnError } from "../src/graph/engine/provider-turn.ts";

const FAKE = ["test", "credential"].join("-");

interface Seen {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function mockFetch(responses: (() => Response)[], seen: Seen[] = []): typeof fetch {
  let i = 0;
  return (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
    const make = responses[Math.min(i++, responses.length - 1)];
    return make();
  }) as typeof fetch;
}

const json = (obj: unknown, status = 200, headers: Record<string, string> = {}) => () =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json", ...headers } });
const text = (body: string, status: number, headers: Record<string, string> = {}) => () => new Response(body, { status, headers });
const sse = (chunks: unknown[], split = 7) => () => {
  const all = new TextEncoder().encode(chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join(""));
  const parts: Uint8Array[] = [];
  for (let i = 0; i < all.length; i += split) parts.push(all.slice(i, i + split));
  return new Response(
    new ReadableStream({
      start(ctrl) {
        for (const p of parts) ctrl.enqueue(p);
        ctrl.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
};

const req = (over: Partial<CompiledRequest> = {}): CompiledRequest => ({
  body: { model: "m", messages: [{ role: "user", content: "hi" }], stream: true },
  toolNames: ["read_file", "write_file"],
  ...over,
});

function provider(profile: DialectProfile, responses: (() => Response)[], seen: Seen[] = [], over: Partial<OpenAICompatOptions> = {}) {
  const sleeps: number[] = [];
  const p = createOpenAICompatProvider(profile, {
    apiKey: FAKE,
    fetchImpl: mockFetch(responses, seen),
    random: () => 0.5,
    nowMs: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...over,
  });
  return { p, sleeps };
}

const run = (prov: ReturnType<typeof provider>["p"], r = req(), signal = new AbortController().signal) =>
  assembleResponse(prov.send(r, signal), { toolNames: r.toolNames });

describe("OpenCode Go profile", () => {
  test("profile defaults: inference/go/openai/v1, deepseek-v4.1-flash, session header, pass-back required", () => {
    expect(OPENCODE_GO.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1");
    expect(OPENCODE_GO.defaultModel).toBe("deepseek-v4.1-flash");
    expect(OPENCODE_GO.sessionHeader).toBe("x-opencode-session");
    expect(OPENCODE_GO.passBack).toBe("required");
  });

  test("posts the compiled body byte for byte, with the session header and bearer credentials", async () => {
    const seen: Seen[] = [];
    const { p } = provider(OPENCODE_GO, [json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })], seen);
    const r = req({ headers: { "x-opencode-session": "abc123" } });
    await run(p, r);
    expect(seen[0].url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
    expect(seen[0].body).toBe(JSON.stringify(r.body));
    expect(seen[0].headers["x-opencode-session"]).toBe("abc123");
    expect(seen[0].headers.Authorization).toBe(`Bearer ${FAKE}`);
    expect(JSON.parse(seen[0].body).tool_choice).toBeUndefined();
  });

  test("a streamed DeepSeek turn: reasoning_content, split tool-call arguments, Go usage with cache tokens", async () => {
    const { p } = provider(OPENCODE_GO, [
      sse([
        { choices: [{ delta: { role: "assistant", reasoning_content: "need the " } }] },
        { choices: [{ delta: { reasoning_content: "file" } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: "" } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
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
      ]),
    ]);
    const r = await run(p);
    expect(r.reasoning).toEqual([{ field: "reasoning_content", text: "need the file" }]);
    expect(r.toolCalls).toEqual([{ id: "call_1", idGenerated: false, name: "read_file", args: { path: "a.ts" } }]);
    expect(r.parsedVia).toBe("native");
    expect(r.usage).toEqual({ inputTokens: 1200, outputTokens: 40, cacheReadTokens: 1000, cacheWriteTokens: 0, reasoningTokens: 12, providerCostUsd: 0 });
  });

  test("missing key fails at once, without a request", async () => {
    const seen: Seen[] = [];
    const { p } = provider(OPENCODE_GO, [json({})], seen, { apiKey: undefined, env: {} });
    const r = await run(p);
    expect(r.error?.kind).toBe("missing_key");
    expect(seen).toHaveLength(0);
  });
});

describe("DeepSeek profile", () => {
  test("a JSON (non-stream) body with reasoning_content and an object-valued arguments field", async () => {
    const { p } = provider(DEEPSEEK, [
      json({
        choices: [
          {
            message: { role: "assistant", content: "", reasoning_content: "plan", tool_calls: [{ id: "t1", function: { name: "read_file", arguments: { path: "b" } } }] },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 9, prompt_cache_hit_tokens: 32 },
      }),
    ]);
    const r = await run(p, req({ body: { model: "deepseek-flash", messages: [] } }));
    expect(r.reasoning).toEqual([{ field: "reasoning_content", text: "plan" }]);
    expect(r.toolCalls[0]).toEqual({ id: "t1", idGenerated: false, name: "read_file", args: { path: "b" } });
    expect(r.usage?.cacheReadTokens).toBe(32);
  });
});

describe("local OpenAI-compatible server (Ollama-shaped)", () => {
  test("no key needed; `reasoning` field recorded under its own name; a <tool_call> in content is parsed", async () => {
    const seen: Seen[] = [];
    const { p } = provider(
      localProfile("http://127.0.0.1:11434/v1/"),
      [json({ choices: [{ message: { content: 'sure <tool_call>{"name":"read_file","arguments":{"path":"c"}}</tool_call>', reasoning: "" }, finish_reason: "stop" }] })],
      seen,
      { apiKey: undefined, env: {} },
    );
    const r = await run(p);
    expect(seen[0].url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(seen[0].headers.Authorization).toBeUndefined();
    expect(r.reasoning).toEqual([{ field: "reasoning", text: "" }]);
    expect(r.parsedVia).toBe("xml_content");
    expect(r.toolCalls).toEqual([{ id: "gen_0", idGenerated: true, name: "read_file", args: { path: "c" } }]);
  });
});

describe("transport errors and retries", () => {
  test("429 and 503 are retried with backoff honoring Retry-After, then succeed", async () => {
    const seen: Seen[] = [];
    const { p, sleeps } = provider(
      OPENCODE_GO,
      [text("busy", 429, { "retry-after": "2" }), text("down", 503), json({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })],
      seen,
    );
    const r = await run(p);
    expect(r.text).toBe("ok");
    expect(seen).toHaveLength(3);
    expect(sleeps[0]).toBe(2000);
    expect(sleeps[1]).toBeLessThanOrEqual(1000);
  });

  test("a 429 whose Retry-After exceeds the backoff cap is not retried and carries the wait", async () => {
    const seen: Seen[] = [];
    const { p, sleeps } = provider(OPENCODE_GO, [text("busy", 429, { "retry-after": "27970" })], seen);
    const r = await run(p);
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(r.error).toMatchObject({ kind: "rate_limited", status: 429, retryAfterMs: 27_970_000 });
    expect(new ProviderTurnError(r.error!).fatal).toBe(true);
  });

  test("transient failures stop after maxTransportRetries and report fallback eligibility", async () => {
    const seen: Seen[] = [];
    const { p } = provider(OPENCODE_GO, [text("down", 503)], seen, { maxTransportRetries: 2 });
    const r = await run(p);
    expect(seen).toHaveLength(3);
    expect(r.error).toMatchObject({ kind: "server", status: 503, fallbackEligible: true, attempts: 3 });
  });

  test("400, 401, 402 and a spend-limit 429 are fatal: one request, no retry", async () => {
    for (const [status, body, kind] of [
      [400, "bad", "bad_request"],
      [401, "no", "auth"],
      [402, "pay", "spend_limit"],
      [429, '{"error":{"type":"enforced_spend_limit_reached"}}', "spend_limit"],
    ] as const) {
      const seen: Seen[] = [];
      const { p } = provider(OPENCODE_GO, [text(body, status)], seen);
      const r = await run(p);
      expect(seen).toHaveLength(1);
      expect(r.error).toMatchObject({ kind, status, fallbackEligible: false });
    }
  });

  test("network errors are retried, then reported", async () => {
    let calls = 0;
    const p = createOpenAICompatProvider(OPENCODE_GO, {
      apiKey: FAKE,
      fetchImpl: (async () => {
        calls++;
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
      random: () => 0,
      nowMs: () => 0,
      sleep: async () => {},
      maxTransportRetries: 1,
    });
    const r = await run(p);
    expect(calls).toBe(2);
    expect(r.error).toMatchObject({ kind: "network", fallbackEligible: true });
  });

  test("abort reaches fetch and is never retried", async () => {
    const ctrl = new AbortController();
    let sawSignal: AbortSignal | undefined;
    let calls = 0;
    const p = createOpenAICompatProvider(OPENCODE_GO, {
      apiKey: FAKE,
      fetchImpl: ((_u: unknown, init?: RequestInit) => {
        calls++;
        sawSignal = init?.signal ?? undefined;
        return new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
      }) as unknown as typeof fetch,
      random: () => 0,
      nowMs: () => 0,
      sleep: async () => {},
    });
    const pending = run(p, req(), ctrl.signal);
    await Promise.resolve();
    ctrl.abort();
    const r = await pending;
    expect(sawSignal).toBe(ctrl.signal);
    expect(calls).toBe(1);
    expect(r.error?.kind).toBe("aborted");
  });

  test("a 200 with a provider error body, invalid JSON, or no message is malformed, not completed", async () => {
    for (const make of [json({ error: { message: "overloaded" } }), text("<html>", 200), json({ choices: [] })]) {
      const { p } = provider(OPENCODE_GO, [make]);
      const r = await run(p);
      expect(r.error?.kind).toBe("malformed_response");
    }
  });
});
