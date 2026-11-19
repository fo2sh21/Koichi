import { describe, expect, test } from "bun:test";
import { getJson, postChat } from "../../src/calibrate/http.ts";
import type { ProbeContext } from "../../src/calibrate/types.ts";
import { createFakeServer, jsonResponse, sseResponse, textResponse } from "./fake-server.ts";

function makeCtx(fetchImpl: typeof fetch, over: Partial<ProbeContext> = {}): ProbeContext {
  return {
    baseUrl: "http://localhost:11434/v1/",
    apiKey: "fake-api-cred",
    model: "test-model",
    fetch: fetchImpl,
    nowMs: () => 0,
    timeoutMs: 200,
    ...over,
  };
}

describe("calibrate http", () => {
  test("postChat sends bearer header, normalized URL, and parses JSON and SSE", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const reqBody = body as Record<string, unknown>;
        if (reqBody.stream === true) {
          return sseResponse([
            { choices: [{ delta: { content: "hi" } }] },
            { usage: { prompt_tokens: 5, completion_tokens: 2 } },
            "[DONE]",
          ]);
        }
        return jsonResponse({ id: "c1", choices: [{ message: { content: "OK" } }] }, 200, { "x-req": "1" });
      },
    ]);

    const ctx = makeCtx(server.fetch);
    const nonStream = await postChat(ctx, { model: "test-model", messages: [] }, { stream: false });
    expect(nonStream.status).toBe(200);
    expect(nonStream.json).toEqual({ id: "c1", choices: [{ message: { content: "OK" } }] });
    expect(nonStream.headers["x-req"]).toBe("1");
    expect(server.requests[0]!.url).toBe("http://localhost:11434/v1/chat/completions");
    expect(server.requests[0]!.headers["authorization"]).toBe("Bearer fake-api-cred");
    expect(server.requests[0]!.body).toEqual({ model: "test-model", messages: [], stream: false });

    const streamed = await postChat(ctx, { model: "test-model", messages: [] }, { stream: true });
    expect(streamed.status).toBe(200);
    expect(streamed.sse).toEqual([
      { choices: [{ delta: { content: "hi" } }] },
      { usage: { prompt_tokens: 5, completion_tokens: 2 } },
    ]);
  });

  test("getJson sends GET with bearer key when present and omits it when absent", async () => {
    const server = createFakeServer([
      (url) => (url.endsWith("/models") ? jsonResponse({ data: [{ id: "m1" }] }) : undefined),
    ]);

    const r1 = await getJson(makeCtx(server.fetch), "/models");
    expect(r1.status).toBe(200);
    expect(r1.json).toEqual({ data: [{ id: "m1" }] });
    expect(server.requests[0]!.method).toBe("GET");
    expect(server.requests[0]!.headers["authorization"]).toBe("Bearer fake-api-cred");

    const r2 = await getJson(makeCtx(server.fetch, { apiKey: undefined }), "models");
    expect(r2.status).toBe(200);
    expect(server.requests[1]!.headers["authorization"]).toBeUndefined();
  });

  test("timeout returns a result instead of throwing and aborts the signal", async () => {
    let sawAbort = false;
    const hangingFetch = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          sawAbort = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      })) as typeof fetch;

    const r1 = await postChat(makeCtx(hangingFetch, { timeoutMs: 25 }), { model: "m" }, { stream: false });
    expect(r1.status).toBe(0);
    expect(r1.timedOut).toBe(true);
    expect(r1.error).toBe("timeout");
    expect(sawAbort).toBe(true);

    const ignoringSignalFetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const r2 = await getJson(makeCtx(ignoringSignalFetch, { timeoutMs: 25 }), "/models");
    expect(r2.status).toBe(0);
    expect(r2.timedOut).toBe(true);
    expect(r2.error).toBe("timeout");
  });

  test("network error returns a result instead of throwing", async () => {
    const failingFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const r = await postChat(makeCtx(failingFetch), { model: "m" }, { stream: false });
    expect(r.status).toBe(0);
    expect(r.timedOut).toBeUndefined();
    expect(r.error).toContain("ECONNREFUSED");
    expect(r.json).toBeUndefined();
  });

  test("non-JSON body returns status and text without throwing", async () => {
    const server = createFakeServer([() => textResponse("<html>502 Bad Gateway</html>", 502)]);
    const r = await postChat(makeCtx(server.fetch), { model: "m" }, { stream: false });
    expect(r.status).toBe(502);
    expect(r.json).toBeUndefined();
    expect(r.text).toBe("<html>502 Bad Gateway</html>");
    expect(r.error).toBe("invalid_json");
  });
});
