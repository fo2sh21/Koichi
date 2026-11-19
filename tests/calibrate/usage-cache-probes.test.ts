import { describe, expect, test } from "bun:test";
import { cacheReuseProbe } from "../../src/calibrate/probes/cache-reuse.ts";
import { usageFieldsProbe } from "../../src/calibrate/probes/usage-fields.ts";
import type { ProbeContext } from "../../src/calibrate/types.ts";
import { createFakeServer, jsonResponse, sseResponse, textResponse } from "./fake-server.ts";

function makeCtx(fetchImpl: typeof fetch, over: Partial<ProbeContext> = {}): ProbeContext {
  return {
    baseUrl: "http://localhost:11434/v1",
    model: "test-model",
    fetch: fetchImpl,
    nowMs: () => 0,
    timeoutMs: 500,
    ...over,
  };
}

describe("usage-fields probe", () => {
  test("detects streamUsage, prompt_tokens_details.cached_tokens, and reasoning_content", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if (b.stream === true) {
          return sseResponse([
            { choices: [{ delta: { reasoning_content: "thinking..." } }] },
            { choices: [{ delta: { content: "OK" }, finish_reason: "stop" }] },
            {
              usage: {
                prompt_tokens: 10,
                completion_tokens: 4,
                prompt_tokens_details: { cached_tokens: 0 },
              },
            },
            "[DONE]",
          ]);
        }
        return jsonResponse({
          choices: [{ message: { content: "OK", reasoning_content: "thinking..." } }],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 4,
            prompt_tokens_details: { cached_tokens: 0 },
          },
        });
      },
    ]);

    const res = await usageFieldsProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      observed: {
        streamUsage: true,
        cachedTokensField: "usage.prompt_tokens_details.cached_tokens",
        reasoningField: "reasoning_content",
      },
    });
    expect(server.requests).toHaveLength(2);
    expect((server.requests[0]!.body as Record<string, unknown>).stream).toBe(true);
    expect((server.requests[0]!.body as Record<string, unknown>).stream_options).toEqual({
      include_usage: true,
    });
    expect((server.requests[1]!.body as Record<string, unknown>).stream).toBe(false);
  });

  test("detects each cached-field shape and reasoning field while ignoring empty reasoning strings", async () => {
    const cases: Array<{ usage: Record<string, unknown>; extra?: Record<string, unknown>; field: string }> = [
      {
        usage: { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 0 },
        field: "usage.prompt_cache_hit_tokens",
      },
      {
        usage: { prompt_tokens: 10, completion_tokens: 2, opencode: { tokens: { cache_read: 0 } } },
        field: "usage.opencode.tokens.cache_read",
      },
      {
        usage: { prompt_tokens: 10, completion_tokens: 2, cached_tokens: 0 },
        field: "usage.cached_tokens",
      },
      {
        usage: { prompt_tokens: 10, completion_tokens: 2 },
        extra: { timings: { cache_n: 0 } },
        field: "timings.cache_n",
      },
    ];

    for (const c of cases) {
      const server = createFakeServer([
        (_url, body) => {
          const b = body as Record<string, unknown>;
          if (b.stream === true) {
            return sseResponse([{ choices: [{ delta: { content: "OK" } }] }, "[DONE]"]);
          }
          return jsonResponse({
            choices: [{ message: { content: "OK", reasoning_content: "", reasoning: "step" } }],
            usage: c.usage,
            ...(c.extra ?? {}),
          });
        },
      ]);

      const res = await usageFieldsProbe.run(makeCtx(server.fetch));
      expect(res).toEqual({
        status: "pass",
        observed: {
          streamUsage: false,
          cachedTokensField: c.field,
          reasoningField: "reasoning",
        },
      });
    }
  });

  test("returns nulls and streamUsage false when server omits all usage and reasoning", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if (b.stream === true) {
          return sseResponse([{ choices: [{ delta: { content: "OK" } }] }, "[DONE]"]);
        }
        return jsonResponse({ choices: [{ message: { content: "OK" } }] });
      },
    ]);

    const res = await usageFieldsProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      observed: {
        streamUsage: false,
        cachedTokensField: null,
        reasoningField: null,
      },
    });
  });

  test("tolerates stream_options rejection by falling back to non-streamed inspection", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if (b.stream === true) {
          return jsonResponse({ error: { message: "unknown field stream_options" } }, 400);
        }
        return jsonResponse({
          choices: [{ message: { content: "OK" } }],
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        });
      },
    ]);

    const res = await usageFieldsProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      observed: {
        streamUsage: false,
        cachedTokensField: null,
        reasoningField: null,
      },
    });
  });
});

describe("cache-reuse probe", () => {
  test("sends identical ~2000-token prefix twice with different last messages and detects inside counting", async () => {
    let call = 0;
    const server = createFakeServer([
      () => {
        call++;
        if (call === 1) {
          return jsonResponse({
            choices: [{ message: { content: "alpha" } }],
            usage: {
              prompt_tokens: 2010,
              completion_tokens: 2,
              prompt_tokens_details: { cached_tokens: 0 },
            },
          });
        }
        return jsonResponse({
          choices: [{ message: { content: "beta" } }],
          usage: {
            prompt_tokens: 2012,
            completion_tokens: 2,
            prompt_tokens_details: { cached_tokens: 1920 },
          },
        });
      },
    ]);

    const res = await cacheReuseProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      observed: { cacheReuse: true, cachedInsideInput: true },
    });

    expect(server.requests).toHaveLength(2);
    const b1 = server.requests[0]!.body as { messages: Array<{ role: string; content: string }> };
    const b2 = server.requests[1]!.body as { messages: Array<{ role: string; content: string }> };
    expect(b1.messages[0]!.content).toBe(b2.messages[0]!.content);
    expect(b1.messages[0]!.content.length).toBeGreaterThanOrEqual(7900);
    expect(b1.messages[1]!.content).not.toBe(b2.messages[1]!.content);
  });

  test("detects outside counting when prompt_tokens drops by cached amount (prompt_cache_hit_tokens)", async () => {
    let call = 0;
    const server = createFakeServer([
      () => {
        call++;
        if (call === 1) {
          return jsonResponse({
            choices: [{ message: { content: "alpha" } }],
            usage: { prompt_tokens: 2010, completion_tokens: 2, prompt_cache_hit_tokens: 0 },
          });
        }
        return jsonResponse({
          choices: [{ message: { content: "beta" } }],
          usage: { prompt_tokens: 90, completion_tokens: 2, prompt_cache_hit_tokens: 1920 },
        });
      },
    ]);

    const res = await cacheReuseProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      observed: { cacheReuse: true, cachedInsideInput: false },
    });
  });

  test("detects cacheReuse via opencode.tokens.cache_read", async () => {
    let call = 0;
    const server = createFakeServer([
      () => {
        call++;
        return jsonResponse({
          choices: [{ message: { content: "ok" } }],
          usage: {
            prompt_tokens: call === 1 ? 2010 : 110,
            completion_tokens: 2,
            opencode: { tokens: { cache_read: call === 1 ? 0 : 1900 } },
          },
        });
      },
    ]);

    const res = await cacheReuseProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      observed: { cacheReuse: true, cachedInsideInput: false },
    });
  });

  test("reports cacheReuse false when cached tokens are 0 or absent", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 2010, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } },
        }),
    ]);

    const res = await cacheReuseProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { cacheReuse: false } });
    expect("cachedInsideInput" in res.observed!).toBe(false);
  });

  test("leaves cachedInsideInput out when counting is unclear", async () => {
    let call = 0;
    const server = createFakeServer([
      () => {
        call++;
        if (call === 1) {
          return jsonResponse({
            choices: [{ message: { content: "alpha" } }],
            usage: { prompt_tokens: 2010, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } },
          });
        }
        return jsonResponse({
          choices: [{ message: { content: "beta" } }],
          usage: { prompt_tokens: 1400, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1920 } },
        });
      },
    ]);

    const res = await cacheReuseProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { cacheReuse: true } });
    expect("cachedInsideInput" in res.observed!).toBe(false);
  });

  test("returns unsupported when server reports no usage at all", async () => {
    const server = createFakeServer([
      () => jsonResponse({ choices: [{ message: { content: "ok" } }] }),
    ]);

    const res = await cacheReuseProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("unsupported");
  });

  test("returns error on 5xx", async () => {
    const server = createFakeServer([() => textResponse("down", 503)]);
    const res = await cacheReuseProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("error");
  });
});

describe("usage-fields probe stream failure", () => {
  test("leaves streamUsage out when the streamed request fails for another reason", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if (b.stream === true) return jsonResponse({ error: { message: "overloaded" } }, 503);
        return jsonResponse({
          choices: [{ message: { content: "OK" } }],
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        });
      },
    ]);

    const res = await usageFieldsProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("pass");
    expect(res.observed && "streamUsage" in res.observed).toBe(false);
  });
});
