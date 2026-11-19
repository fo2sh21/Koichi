import { describe, expect, test } from "bun:test";
import { maxTokensProbe } from "../../src/calibrate/probes/max-tokens.ts";
import type { ProbeContext } from "../../src/calibrate/types.ts";
import { createFakeServer, jsonResponse, textResponse } from "./fake-server.ts";

function makeCtx(fetchImpl: typeof fetch): ProbeContext {
  return {
    baseUrl: "http://localhost:11434/v1",
    model: "test-model",
    fetch: fetchImpl,
    nowMs: () => 0,
    timeoutMs: 500,
  };
}

describe("max-tokens probe", () => {
  test("prefers max_tokens when both max_completion_tokens and max_tokens return 200", async () => {
    const server = createFakeServer([() => jsonResponse({ choices: [{ message: { content: "OK" } }] }, 200)]);
    const res = await maxTokensProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { maxTokensField: "max_tokens" } });
    expect(server.requests).toHaveLength(2);
    expect(server.requests[0]!.body).toEqual({
      model: "test-model",
      messages: [{ role: "user", content: "Reply with OK" }],
      max_completion_tokens: 16,
      stream: false,
    });
    expect(server.requests[1]!.body).toEqual({
      model: "test-model",
      messages: [{ role: "user", content: "Reply with OK" }],
      max_tokens: 16,
      stream: false,
    });
  });

  test("selects max_completion_tokens when only max_completion_tokens returns 200", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if ("max_completion_tokens" in b) return jsonResponse({ ok: true }, 200);
        return jsonResponse({ error: { message: "Unsupported parameter: max_tokens" } }, 400);
      },
    ]);
    const res = await maxTokensProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { maxTokensField: "max_completion_tokens" } });
  });

  test("selects max_tokens when only max_tokens returns 200", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if ("max_tokens" in b) return jsonResponse({ ok: true }, 200);
        return jsonResponse({ error: { message: "Unknown field: max_completion_tokens" } }, 400);
      },
    ]);
    const res = await maxTokensProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { maxTokensField: "max_tokens" } });
  });

  test("infers max_tokens when neither returns 200 and only max_completion_tokens gets 400 mentioning it", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if ("max_completion_tokens" in b) return textResponse("Unknown parameter: max_completion_tokens", 400);
        return textResponse("upstream overloaded", 503);
      },
    ]);
    const res = await maxTokensProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("pass");
    expect(res.observed).toEqual({ maxTokensField: "max_tokens" });
  });

  test("infers max_completion_tokens when neither returns 200 and only max_tokens gets 400 mentioning it", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if ("max_tokens" in b) {
          return jsonResponse({ error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." } }, 400);
        }
        return jsonResponse({ error: { message: "rate limited" } }, 429);
      },
    ]);
    const res = await maxTokensProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("pass");
    expect(res.observed).toEqual({ maxTokensField: "max_completion_tokens" });
  });

  test("fails with HTTP statuses in detail when both fail without a single conclusive 400", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if ("max_completion_tokens" in b) return textResponse("bad max_completion_tokens", 400);
        return textResponse("bad max_tokens", 400);
      },
    ]);
    const bothRejected = await maxTokensProbe.run(makeCtx(server.fetch));
    expect(bothRejected.status).toBe("fail");
    expect(bothRejected.detail).toContain("400");

    const server500 = createFakeServer([() => textResponse("down", 502)]);
    const bothServerError = await maxTokensProbe.run(makeCtx(server500.fetch));
    expect(bothServerError.status).toBe("fail");
    expect(bothServerError.detail).toContain("502");
  });

  test("returns error when both requests suffer network errors", async () => {
    const failingFetch = (async () => {
      throw new Error("socket closed");
    }) as unknown as typeof fetch;
    const res = await maxTokensProbe.run(makeCtx(failingFetch));
    expect(res.status).toBe("error");
    expect(res.detail).toContain("socket closed");
  });
});
