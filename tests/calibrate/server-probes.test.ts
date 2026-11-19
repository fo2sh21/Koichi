import { describe, expect, test } from "bun:test";
import { effectiveContextProbe } from "../../src/calibrate/probes/effective-context.ts";
import { serverTypeProbe } from "../../src/calibrate/probes/server-type.ts";
import type { ProbeContext } from "../../src/calibrate/types.ts";
import { createFakeServer, jsonResponse, textResponse } from "./fake-server.ts";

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

describe("server-type probe", () => {
  test("detects ollama via /api/version, strips /v1 for non-/v1 paths, reads advertisedContext, and sends no POST", async () => {
    const server = createFakeServer([
      (url) => {
        if (url === "http://localhost:11434/api/version") {
          return jsonResponse({ version: "0.5.4" });
        }
        if (url === "http://localhost:11434/v1/models") {
          return jsonResponse({
            object: "list",
            data: [{ id: "test-model", context_length: 8192 }],
          });
        }
        return jsonResponse({ error: "not found" }, 404);
      },
    ]);

    const res = await serverTypeProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      observed: { serverType: "ollama", advertisedContext: 8192 },
    });
    expect(server.requests.length).toBeGreaterThan(0);
    expect(server.requests.every((r) => r.method === "GET")).toBe(true);
    expect(server.requests.some((r) => r.url === "http://localhost:11434/api/version")).toBe(true);
    expect(server.requests.some((r) => r.url.includes("/v1/api/"))).toBe(false);
  });

  test("detects ollama via /api/show when /api/version fails", async () => {
    const server = createFakeServer([
      (url) => {
        if (url === "http://localhost:11434/api/version") return textResponse("not found", 404);
        if (url === "http://localhost:11434/api/show") return jsonResponse({ context_length: 16384 });
        return jsonResponse({ error: "not found" }, 404);
      },
    ]);

    const res = await serverTypeProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      observed: { serverType: "ollama", advertisedContext: 16384 },
    });
    expect(server.requests.every((r) => r.method === "GET")).toBe(true);
  });

  test("detects llama.cpp via /props and reads n_ctx", async () => {
    const server = createFakeServer([
      (url) => {
        if (url === "http://localhost:8080/props") {
          return jsonResponse({ default_generation_settings: { n_ctx: 32768 }, total_slots: 2 });
        }
        return jsonResponse({ error: "not found" }, 404);
      },
    ]);

    const res = await serverTypeProbe.run(makeCtx(server.fetch, { baseUrl: "http://localhost:8080/v1" }));
    expect(res).toEqual({
      status: "pass",
      observed: { serverType: "llama.cpp", advertisedContext: 32768 },
    });
    expect(server.requests.every((r) => r.method === "GET")).toBe(true);
  });

  test("detects lmstudio via /api/v1/models and reads loaded context_length instead of max_context_length", async () => {
    const server = createFakeServer([
      (url) => {
        if (url === "http://localhost:1234/api/v1/models") {
          return jsonResponse({
            models: [
              {
                key: "test-model",
                max_context_length: 131072,
                loaded_instances: [{ id: "test-model", config: { context_length: 24576 } }],
              },
            ],
          });
        }
        return jsonResponse({ error: "not found" }, 404);
      },
    ]);

    const res = await serverTypeProbe.run(makeCtx(server.fetch, { baseUrl: "http://localhost:1234/v1" }));
    expect(res).toEqual({
      status: "pass",
      observed: { serverType: "lmstudio", advertisedContext: 24576 },
    });
    expect(server.requests.every((r) => r.method === "GET")).toBe(true);
  });

  test("detects vllm via /v1/models max_model_len and prefers max_model_len over context_length and n_ctx", async () => {
    const server = createFakeServer([
      (url) => {
        if (url === "http://localhost:8000/v1/models") {
          return jsonResponse({
            object: "list",
            data: [
              { id: "other-model", max_model_len: 4096 },
              { id: "test-model", max_model_len: 65536, context_length: 32768, n_ctx: 16384 },
            ],
          });
        }
        return jsonResponse({ error: "not found" }, 404);
      },
    ]);

    const res = await serverTypeProbe.run(makeCtx(server.fetch, { baseUrl: "http://localhost:8000/v1" }));
    expect(res).toEqual({
      status: "pass",
      observed: { serverType: "vllm", advertisedContext: 65536 },
    });
    expect(server.requests.every((r) => r.method === "GET")).toBe(true);
  });

  test("falls back to openai-compatible when vendor endpoints fail or return 500", async () => {
    const server = createFakeServer([
      (url) => {
        if (url === "http://localhost:11434/v1/models") {
          return jsonResponse({ object: "list", data: [{ id: "test-model" }] });
        }
        return textResponse("not implemented", 501);
      },
    ]);

    const res = await serverTypeProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      observed: { serverType: "openai-compatible" },
    });
    expect(server.requests.every((r) => r.method === "GET")).toBe(true);
  });

  test("returns error when every GET suffers a network failure", async () => {
    const failingFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const res = await serverTypeProbe.run(makeCtx(failingFetch));
    expect(res.status).toBe("error");
    expect(res.detail).toContain("ECONNREFUSED");
  });
});

describe("effective-context probe", () => {
  test("sends ~8000 token prompt by default and reports effectiveContextAtLeast when not truncated", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as { messages: Array<{ content: string }> };
        const approxTokens = Math.round(b.messages[0]!.content.length / 4);
        return jsonResponse({
          choices: [{ message: { content: "OK" } }],
          usage: { prompt_tokens: approxTokens - 200, completion_tokens: 2 },
        });
      },
    ]);

    const res = await effectiveContextProbe.run(
      makeCtx(server.fetch, { maxTokensField: "max_completion_tokens" }),
    );
    expect(res.status).toBe("pass");
    expect(res.detail).toBeUndefined();
    const body = server.requests[0]!.body as {
      messages: Array<{ content: string }>;
      max_completion_tokens: number;
      stream: boolean;
    };
    const promptLen = body.messages[0]!.content.length;
    expect(promptLen).toBeGreaterThanOrEqual(31_900);
    expect(promptLen).toBeLessThanOrEqual(32_200);
    expect(body.messages[0]!.content).toContain("Reply with OK.");
    expect(body.max_completion_tokens).toBe(16);
    expect(body.stream).toBe(false);
    expect(res.observed?.effectiveContextAtLeast as number).toBeGreaterThanOrEqual(7500);
    expect(res.observed?.effectiveContext).toBeUndefined();
  });

  test("detects silent truncation when prompt_tokens is under 60% of estimate", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [{ message: { content: "OK" } }],
          usage: { prompt_tokens: 4096, completion_tokens: 2 },
        }),
    ]);

    const res = await effectiveContextProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({
      status: "pass",
      detail: "truncated",
      observed: { effectiveContext: 4096 },
    });
  });

  test("honors ProbeContext.contextProbeTokens to send a larger prompt", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [{ message: { content: "OK" } }],
          usage: { prompt_tokens: 8192, completion_tokens: 2 },
        }),
    ]);

    const res = await effectiveContextProbe.run(
      makeCtx(server.fetch, { contextProbeTokens: 16000 }),
    );
    const body = server.requests[0]!.body as { messages: Array<{ content: string }> };
    expect(body.messages[0]!.content.length).toBeGreaterThanOrEqual(63_900);
    expect(res).toEqual({
      status: "pass",
      detail: "truncated",
      observed: { effectiveContext: 8192 },
    });
  });

  test("returns unsupported when server returns no usage", async () => {
    const server = createFakeServer([
      () => jsonResponse({ choices: [{ message: { content: "OK" } }] }),
    ]);

    const res = await effectiveContextProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("unsupported");
  });

  test("returns fail on 4xx and error on 5xx", async () => {
    const server400 = createFakeServer([
      () => jsonResponse({ error: { message: "context exceeded" } }, 400),
    ]);
    expect((await effectiveContextProbe.run(makeCtx(server400.fetch))).status).toBe("fail");

    const server500 = createFakeServer([() => textResponse("down", 502)]);
    expect((await effectiveContextProbe.run(makeCtx(server500.fetch))).status).toBe("error");
  });
});
