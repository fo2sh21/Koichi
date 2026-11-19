import { describe, expect, test } from "bun:test";
import { streamToolsProbe } from "../../src/calibrate/probes/stream-tools.ts";
import { toolCallProbe } from "../../src/calibrate/probes/tool-call.ts";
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

describe("tool-call probe", () => {
  test("detects native tool call and sends expected request body with default max_tokens", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Tokyo"}' } },
                ],
              },
            },
          ],
        }),
    ]);

    const res = await toolCallProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { toolCallMode: "native" } });

    const body = server.requests[0]!.body as Record<string, unknown>;
    expect(body.stream).toBe(false);
    expect(body.max_tokens).toBeLessThanOrEqual(256);
    expect(body.max_completion_tokens).toBeUndefined();
    expect(Array.isArray(body.tools)).toBe(true);
    expect((body.tools as Array<{ function: { name: string } }>)[0]!.function.name).toBe("get_weather");
  });

  test("honors ctx.maxTokensField when set to max_completion_tokens", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [{ id: "c1", function: { name: "get_weather", arguments: '{"city":"Tokyo"}' } }],
              },
            },
          ],
        }),
    ]);

    const res = await toolCallProbe.run(makeCtx(server.fetch, { maxTokensField: "max_completion_tokens" }));
    expect(res.status).toBe("pass");
    const body = server.requests[0]!.body as Record<string, unknown>;
    expect(body.max_completion_tokens).toBeLessThanOrEqual(256);
    expect(body.max_tokens).toBeUndefined();
  });

  test("rejects malformed native tool call as none and fail", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                content: "",
                tool_calls: [{ id: "c1", type: "function", function: { name: "get_weather", arguments: "{broken" } }],
              },
            },
          ],
        }),
    ]);

    const res = await toolCallProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("fail");
    expect(res.observed).toEqual({ toolCallMode: "none" });
  });

  test("detects text-format calls in content and reasoning_content", async () => {
    const formats: Array<{ name: string; message: Record<string, unknown> }> = [
      {
        name: "xml_content",
        message: { content: '<tool_call>{"name":"get_weather","arguments":{"city":"Tokyo"}}</tool_call>' },
      },
      {
        name: "xml_reasoning",
        message: {
          content: "",
          reasoning_content: 'Thinking...\n<tool_call>{"name":"get_weather","arguments":{"city":"Tokyo"}}</tool_call>',
        },
      },
      {
        name: "tool_request",
        message: { content: '[TOOL_REQUEST]{"name":"get_weather","arguments":{"city":"Tokyo"}}[END_TOOL_REQUEST]' },
      },
      {
        name: "fenced_json",
        message: { content: '```json\n{"name":"get_weather","arguments":{"city":"Tokyo"}}\n```' },
      },
      {
        name: "bare_json",
        message: { content: '{"name":"get_weather","arguments":{"city":"Tokyo"}}' },
      },
    ];

    for (const fmt of formats) {
      const server = createFakeServer([() => jsonResponse({ choices: [{ finish_reason: "stop", message: fmt.message }] })]);
      const res = await toolCallProbe.run(makeCtx(server.fetch));
      expect(res).toEqual({ status: "pass", observed: { toolCallMode: fmt.name } });
    }
  });

  test("returns none and fail when model responds with plain text", async () => {
    const server = createFakeServer([
      () => jsonResponse({ choices: [{ finish_reason: "stop", message: { content: "It is sunny in Tokyo." } }] }),
    ]);

    const res = await toolCallProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("fail");
    expect(res.observed).toEqual({ toolCallMode: "none" });
  });
});

describe("stream-tools probe", () => {
  test("detects split argument deltas and sends stream flags", async () => {
    const server = createFakeServer([
      () =>
        sseResponse([
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":' } }],
                },
              },
            ],
          },
          {
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, function: { arguments: '"Tokyo"}' } }] },
              },
            ],
          },
          { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
          "[DONE]",
        ]),
    ]);

    const res = await streamToolsProbe.run(makeCtx(server.fetch, { maxTokensField: "max_completion_tokens" }));
    expect(res).toEqual({ status: "pass", observed: { streaming: true, streamingToolCalls: true } });

    const body = server.requests[0]!.body as Record<string, unknown>;
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.max_completion_tokens).toBeLessThanOrEqual(256);
    expect(Array.isArray(body.tools)).toBe(true);
  });

  test("sets streamingToolCalls false when each call arrives whole in one chunk", async () => {
    const server = createFakeServer([
      () =>
        sseResponse([
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, id: "call_1", function: { name: "get_weather", arguments: "" } }],
                },
              },
            ],
          },
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '{"city":"Tokyo"}' } }],
                },
              },
            ],
          },
          {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{ index: 1, id: "call_2", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }],
                },
              },
            ],
          },
          "[DONE]",
        ]),
    ]);

    const res = await streamToolsProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { streaming: true, streamingToolCalls: false } });
  });

  test("leaves streamingToolCalls out when SSE stream contains no tool call", async () => {
    const server = createFakeServer([
      () =>
        sseResponse([
          { choices: [{ index: 0, delta: { content: "Sunny in Tokyo." } }] },
          { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
          "[DONE]",
        ]),
    ]);

    const res = await streamToolsProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { streaming: true } });
    expect("streamingToolCalls" in res.observed!).toBe(false);
  });

  test("sets streaming false when server returns non-SSE JSON", async () => {
    const server = createFakeServer([
      () => jsonResponse({ choices: [{ message: { content: "No stream" } }] }),
    ]);

    const res = await streamToolsProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("pass");
    expect(res.observed).toEqual({ streaming: false });
  });
});
