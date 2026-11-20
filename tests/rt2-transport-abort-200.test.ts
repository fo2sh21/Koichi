import { describe, expect, test } from "bun:test";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createOpenAICompatProvider } from "../src/providers/openai-compat.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";

describe("createHttpProvider checks signal.aborted on 200 OK body and stream reads", () => {
  test("aborting during a 200 OK non-streaming res.text() read yields 'aborted'", async () => {
    const ctrl = new AbortController();
    const provider = createOpenAICompatProvider(
      { ...OPENCODE_GO, streaming: false },
      {
        apiKey: ["test", "k"].join("-"),
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"choices":['));
              init?.signal?.addEventListener("abort", () => {
                controller.close();
              });
            },
          });
          return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
        }) as typeof fetch,
        random: () => 0.5,
        nowMs: () => 0,
        sleep: async () => {},
      },
    );

    const pending = assembleResponse(
      provider.send({ body: { model: "deepseek-v4.1-flash", messages: [] }, toolNames: [] }, ctrl.signal),
      { toolNames: [] },
    );
    await Promise.resolve();
    ctrl.abort();
    const resp = await pending;
    expect(resp.error?.kind).toBe("aborted");
  });

  test("aborting a 200 OK SSE stream mid-flight yields 'aborted'", async () => {
    const ctrl = new AbortController();
    const provider = createOpenAICompatProvider(OPENCODE_GO, {
      apiKey: ["test", "k"].join("-"),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
            );
            init?.signal?.addEventListener("abort", () => {
              controller.close();
            });
          },
        });
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      }) as typeof fetch,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    });

    const pending = assembleResponse(
      provider.send({ body: { model: "deepseek-v4.1-flash", messages: [] }, toolNames: [] }, ctrl.signal),
      {
        toolNames: [],
        onDelta: (ev) => {
          if (ev.type === "text") ctrl.abort();
        },
      },
    );
    const resp = await pending;
    expect(resp.error?.kind).toBe("aborted");
  });
});
