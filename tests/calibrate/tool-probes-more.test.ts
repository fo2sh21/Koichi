import { describe, expect, test } from "bun:test";
import { LONG_ARGUMENT_TEXT, longArgumentProbe } from "../../src/calibrate/probes/long-argument.ts";
import { parallelProbe } from "../../src/calibrate/probes/parallel.ts";
import { toolChoiceRequiredProbe } from "../../src/calibrate/probes/tool-choice-required.ts";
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

describe("parallel probe", () => {
  test("detects parallel tool calls when response holds two or more calls", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  { id: "c1", function: { name: "get_weather", arguments: '{"city":"Tokyo"}' } },
                  { id: "c2", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
                ],
              },
            },
          ],
        }),
    ]);

    const res = await parallelProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { parallelToolCalls: true, parallelParamRejected: false } });

    const body = server.requests[0]!.body as Record<string, unknown>;
    expect(body.parallel_tool_calls).toBe(true);
    expect(body.stream).toBe(false);
    expect(body.max_tokens).toBeLessThanOrEqual(256);
    expect(Array.isArray(body.tools)).toBe(true);
  });

  test("records parallelToolCalls false when response holds one call", async () => {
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

    const res = await parallelProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { parallelToolCalls: false, parallelParamRejected: false } });
  });

  test("records parallelParamRejected true and retries without parallel_tool_calls after 400", async () => {
    const server = createFakeServer([
      (_url, body) => {
        const b = body as Record<string, unknown>;
        if ("parallel_tool_calls" in b) {
          return jsonResponse({ error: { message: "Unknown field: parallel_tool_calls" } }, 400);
        }
        return jsonResponse({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  { id: "c1", function: { name: "get_weather", arguments: '{"city":"Tokyo"}' } },
                  { id: "c2", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
                ],
              },
            },
          ],
        });
      },
    ]);

    const res = await parallelProbe.run(makeCtx(server.fetch));
    expect(server.requests).toHaveLength(2);
    expect(res).toEqual({ status: "pass", observed: { parallelToolCalls: true, parallelParamRejected: true } });
  });

  test("fails when zero calls come back", async () => {
    const server = createFakeServer([
      () => jsonResponse({ choices: [{ finish_reason: "stop", message: { content: "Cannot check both." } }] }),
    ]);

    const res = await parallelProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("fail");
    expect(res.observed).toEqual({ parallelParamRejected: false });
  });
});

describe("tool-choice-required probe", () => {
  test("records honored when a tool call comes back and sends tool_choice required", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [{ id: "c1", function: { name: "get_weather", arguments: '{"city":"London"}' } }],
              },
            },
          ],
        }),
    ]);

    const res = await toolChoiceRequiredProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "pass", observed: { toolChoiceRequired: "honored" } });

    const body = server.requests[0]!.body as Record<string, unknown>;
    expect(body.tool_choice).toBe("required");
    expect(body.stream).toBe(false);
    expect(body.max_tokens).toBeLessThanOrEqual(256);
    expect(Array.isArray(body.tools)).toBe(true);
  });

  test("records ignored when plain text is returned", async () => {
    const server = createFakeServer([
      () => jsonResponse({ choices: [{ finish_reason: "stop", message: { content: "Hello!" } }] }),
    ]);

    const res = await toolChoiceRequiredProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("fail");
    expect(res.observed).toEqual({ toolChoiceRequired: "ignored" });
  });

  test("records rejected on 400", async () => {
    const server = createFakeServer([
      () => jsonResponse({ error: { message: "tool_choice=required is not supported" } }, 400),
    ]);

    const res = await toolChoiceRequiredProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("unsupported");
    expect(res.observed).toEqual({ toolChoiceRequired: "rejected" });
  });

  test("records error on 5xx", async () => {
    const server = createFakeServer([() => textResponse("internal error", 500)]);

    const res = await toolChoiceRequiredProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("error");
    expect(res.observed).toEqual({ toolChoiceRequired: "error" });
  });
});

describe("long-argument probe", () => {
  test("passes when JSON arguments hold at least 90% of the ~3000 char text and uses 2048 max tokens", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    id: "c1",
                    function: {
                      name: "write_note",
                      arguments: JSON.stringify({ text: LONG_ARGUMENT_TEXT.slice(0, Math.ceil(LONG_ARGUMENT_TEXT.length * 0.92)) }),
                    },
                  },
                ],
              },
            },
          ],
        }),
    ]);

    const res = await longArgumentProbe.run(makeCtx(server.fetch, { maxTokensField: "max_completion_tokens" }));
    expect(res).toEqual({ status: "pass", observed: { longArgumentOk: true } });
    expect(LONG_ARGUMENT_TEXT.length).toBeGreaterThanOrEqual(2900);

    const body = server.requests[0]!.body as Record<string, unknown>;
    expect(body.stream).toBe(false);
    expect(body.max_completion_tokens).toBe(2048);
    expect(body.max_tokens).toBeUndefined();
    expect((body.tools as Array<{ function: { name: string } }>)[0]!.function.name).toBe("write_note");
  });

  test("fails when returned text is shorter than 90%", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                tool_calls: [
                  {
                    id: "c1",
                    function: { name: "write_note", arguments: JSON.stringify({ text: "too short" }) },
                  },
                ],
              },
            },
          ],
        }),
    ]);

    const res = await longArgumentProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("fail");
    expect(res.observed).toEqual({ longArgumentOk: false });
  });

  test("fails when arguments are invalid JSON", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "stop",
              message: {
                tool_calls: [{ id: "c1", function: { name: "write_note", arguments: '{"text":"unterminated' } }],
              },
            },
          ],
        }),
    ]);

    const res = await longArgumentProbe.run(makeCtx(server.fetch));
    expect(res.status).toBe("fail");
    expect(res.observed).toEqual({ longArgumentOk: false });
  });

  test("fails with detail truncated when finish_reason is length", async () => {
    const server = createFakeServer([
      () =>
        jsonResponse({
          choices: [
            {
              finish_reason: "length",
              message: {
                tool_calls: [{ id: "c1", function: { name: "write_note", arguments: '{"text":"cut off' } }],
              },
            },
          ],
        }),
    ]);

    const res = await longArgumentProbe.run(makeCtx(server.fetch));
    expect(res).toEqual({ status: "fail", detail: "truncated", observed: { longArgumentOk: false } });
  });
});
