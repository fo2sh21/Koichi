import { describe, expect, test } from "bun:test";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createOpenAICompatProvider } from "../src/providers/openai-compat.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";

describe("abort during error response body read", () => {
  test("aborting while reading a 400 response body yields kind 'aborted', not 'bad_request'", async () => {
    const ctrl = new AbortController();
    const provider = createOpenAICompatProvider(OPENCODE_GO, {
      apiKey: "test-key",
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener("abort", () => {
              controller.error(new DOMException("The operation was aborted.", "AbortError"));
            });
          },
        });
        return new Response(body, { status: 400, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });

    const pending = assembleResponse(
      provider.send({ body: { model: "deepseek-v4.1-flash", messages: [] }, toolNames: [] }, ctrl.signal),
      { toolNames: [] },
    );
    await Promise.resolve();
    ctrl.abort();
    const resp = await pending;
    expect(resp.error?.kind).toBe("aborted");
  });
});
