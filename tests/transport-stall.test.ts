import { describe, expect, test } from "bun:test";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createOpenAICompatProvider } from "../src/providers/openai-compat.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";

const enc = new TextEncoder();
const chunk = (text: string) => enc.encode(`data: {"choices":[{"delta":{"content":"${text}"}}]}\n\n`);

function hangUntilAbort(init?: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  });
}

function sse(init: RequestInit | undefined, parts: Uint8Array[], thenHang: boolean): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const p of parts) controller.enqueue(p);
      if (!thenHang) {
        controller.enqueue(enc.encode("data: [DONE]\n\n"));
        controller.close();
        return;
      }
      init?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function provider(fetchImpl: (init?: RequestInit) => Promise<Response>, streaming = true) {
  return createOpenAICompatProvider(
    { ...OPENCODE_GO, streaming },
    {
      apiKey: ["test", "k"].join("-"),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => fetchImpl(init)) as typeof fetch,
      idleTimeoutMs: 30,
      random: () => 0.5,
      nowMs: () => 0,
      sleep: async () => {},
    },
  );
}

function send(p: ReturnType<typeof provider>, signal = new AbortController().signal) {
  return assembleResponse(p.send({ body: { model: "m", messages: [] }, toolNames: [] }, signal), { toolNames: [] });
}

describe("transport idle timeout", () => {
  test("a request that sends no bytes is resent", async () => {
    let calls = 0;
    const resp = await send(provider((init) => (++calls === 1 ? hangUntilAbort(init) : Promise.resolve(sse(init, [chunk("ok")], false)))));
    expect(calls).toBe(2);
    expect(resp.error).toBeUndefined();
    expect(resp.text).toBe("ok");
    expect(resp.degraded).toEqual(["stalled"]);
  });

  test("a stream that stalls before its first event is resent", async () => {
    let calls = 0;
    const resp = await send(provider((init) => Promise.resolve(sse(init, ++calls === 1 ? [] : [chunk("ok")], calls === 1))));
    expect(calls).toBe(2);
    expect(resp.text).toBe("ok");
  });

  test("a stream that stalls after an event fails without a resend", async () => {
    let calls = 0;
    const resp = await send(provider((init) => (calls++, Promise.resolve(sse(init, [chunk("part")], true)))));
    expect(calls).toBe(1);
    expect(resp.error?.kind).toBe("network");
    expect(resp.error?.fallbackEligible).toBe(false);
  });

  test("resends stop at the retry limit", async () => {
    let calls = 0;
    const resp = await send(provider((init) => (calls++, hangUntilAbort(init))));
    expect(calls).toBe(3);
    expect(resp.error?.kind).toBe("network");
    expect(resp.error?.fallbackEligible).toBe(true);
  });

  test("an outer abort still reports aborted", async () => {
    const ctrl = new AbortController();
    const pending = send(provider((init) => hangUntilAbort(init)), ctrl.signal);
    setTimeout(() => ctrl.abort(), 5);
    expect((await pending).error?.kind).toBe("aborted");
  });

  test("non-streaming profiles have no idle timeout", async () => {
    const resp = await send(
      provider(
        (init) =>
          new Promise((resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            setTimeout(() => resolve(new Response(JSON.stringify({ choices: [{ message: { content: "slow" } }] }), { status: 200, headers: { "content-type": "application/json" } })), 80);
          }),
        false,
      ),
    );
    expect(resp.error).toBeUndefined();
    expect(resp.text).toBe("slow");
  });
});
