import { describe, expect, test } from "bun:test";
import { createAnthropicMockServer } from "./mock-server.ts";

const baseBody = (messages: unknown[], extra: Record<string, unknown> = {}) => ({
  model: "claude-opus-5-5",
  max_tokens: 64000,
  system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
  tools: [{ name: "read_file", description: "read", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }],
  messages,
  cache_control: { type: "ephemeral" },
  stream: true,
  ...extra,
});

async function post(fetchImpl: typeof fetch, body: Record<string, unknown>): Promise<{ status: number; json?: Record<string, unknown>; sseText?: string }> {
  const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": "test", "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (res.status !== 200) return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
  return { status: res.status, sseText: text };
}

function extractSig(sseText: string): string {
  for (const line of sseText.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const ev = JSON.parse(line.slice(6)) as { delta?: { type?: string; signature?: string } };
    if (ev.delta?.type === "signature_delta" && ev.delta.signature) return ev.delta.signature;
  }
  throw new Error("missing signature in SSE");
}

describe("Anthropic mock server enforcement", () => {
  test("rejects forbidden keys: thinking, tool_choice, temperature, top_p, top_k", async () => {
    for (const [key, val] of [
      ["thinking", { type: "enabled", budget_tokens: 1000 }],
      ["tool_choice", { type: "auto" }],
      ["temperature", 0.5],
      ["top_p", 0.9],
      ["top_k", 40],
    ] as const) {
      const mock = createAnthropicMockServer([{ blocks: [{ type: "text", text: "ok" }] }]);
      const r = await post(mock.fetchImpl, baseBody([{ role: "user", content: [{ type: "text", text: "hi" }] }], { [key]: val }));
      expect(r.status).toBe(400);
      expect((r.json as { error: { type: string } }).error.type).toBe("invalid_request_error");
    }
  });

  test("rejects tampered signature or edited prefix with exact Anthropic error message", async () => {
    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "plan" }, { type: "tool_use", id: "t1", name: "read_file", input: { path: "a.ts" } }] },
      { blocks: [{ type: "text", text: "done" }] },
    ]);
    const r0 = await post(mock.fetchImpl, baseBody([{ role: "user", content: [{ type: "text", text: "hi" }] }]));
    expect(r0.status).toBe(200);
    const sig0 = extractSig(r0.sseText!);

    const badSig = await post(
      mock.fetchImpl,
      baseBody([
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan", signature: "sig:wrong" },
            { type: "tool_use", id: "t1", name: "read_file", input: { path: "a.ts" } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      ]),
    );
    expect(badSig.status).toBe(400);
    expect(badSig.json).toEqual({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
      },
    });

    const editedPrefix = await post(
      mock.fetchImpl,
      baseBody([
        { role: "user", content: [{ type: "text", text: "edited" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan", signature: sig0 },
            { type: "tool_use", id: "t1", name: "read_file", input: { path: "a.ts" } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      ]),
    );
    expect(editedPrefix.status).toBe(400);
    expect((editedPrefix.json as { error: { message: string } }).error.message).toBe(
      "messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
    );
  });

  test("allows leading-run thinking removal but rejects middle thinking removal", async () => {
    const mock = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "t0" }, { type: "tool_use", id: "c0", name: "read_file", input: { path: "0" } }] },
      { blocks: [{ type: "thinking", thinking: "t1" }, { type: "tool_use", id: "c1", name: "read_file", input: { path: "1" } }] },
      { blocks: [{ type: "thinking", thinking: "t2" }, { type: "tool_use", id: "c2", name: "read_file", input: { path: "2" } }] },
      { blocks: [{ type: "text", text: "ok" }] },
    ]);
    const u0 = { role: "user", content: [{ type: "text", text: "go" }] };
    const r0 = await post(mock.fetchImpl, baseBody([u0]));
    const sig0 = extractSig(r0.sseText!);
    const a0 = { role: "assistant", content: [{ type: "thinking", thinking: "t0", signature: sig0 }, { type: "tool_use", id: "c0", name: "read_file", input: { path: "0" } }] };
    const tr0 = { role: "user", content: [{ type: "tool_result", tool_use_id: "c0", content: "r0" }] };

    const r1 = await post(mock.fetchImpl, baseBody([u0, a0, tr0]));
    const sig1 = extractSig(r1.sseText!);
    const a1 = { role: "assistant", content: [{ type: "thinking", thinking: "t1", signature: sig1 }, { type: "tool_use", id: "c1", name: "read_file", input: { path: "1" } }] };
    const tr1 = { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "r1" }] };

    const r2 = await post(mock.fetchImpl, baseBody([u0, a0, tr0, a1, tr1]));
    const sig2 = extractSig(r2.sseText!);
    const a2 = { role: "assistant", content: [{ type: "thinking", thinking: "t2", signature: sig2 }, { type: "tool_use", id: "c2", name: "read_file", input: { path: "2" } }] };
    const tr2 = { role: "user", content: [{ type: "tool_result", tool_use_id: "c2", content: "r2" }] };

    const middleDrop = await post(
      mock.fetchImpl,
      baseBody([
        u0,
        a0,
        tr0,
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "read_file", input: { path: "1" } }] },
        tr1,
        a2,
        tr2,
      ]),
    );
    expect(middleDrop.status).toBe(400);
    expect((middleDrop.json as { error: { message: string } }).error.message).toBe(
      "messages.3.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.",
    );

    const mockLead = createAnthropicMockServer([
      { blocks: [{ type: "thinking", thinking: "t0" }, { type: "tool_use", id: "c0", name: "read_file", input: { path: "0" } }] },
      { blocks: [{ type: "thinking", thinking: "t1" }, { type: "tool_use", id: "c1", name: "read_file", input: { path: "1" } }] },
      { blocks: [{ type: "text", text: "ok" }] },
    ]);
    await post(mockLead.fetchImpl, baseBody([u0]));
    const a0Stripped = { role: "assistant", content: [{ type: "tool_use", id: "c0", name: "read_file", input: { path: "0" } }] };
    const lead1 = await post(mockLead.fetchImpl, baseBody([u0, a0Stripped, tr0]));
    expect(lead1.status).toBe(200);
    const leadSig1 = extractSig(lead1.sseText!);
    const lead2 = await post(
      mockLead.fetchImpl,
      baseBody([
        u0,
        a0Stripped,
        tr0,
        { role: "assistant", content: [{ type: "thinking", thinking: "t1", signature: leadSig1 }, { type: "tool_use", id: "c1", name: "read_file", input: { path: "1" } }] },
        tr1,
      ]),
    );
    expect(lead2.status).toBe(200);
  });

  test("rejects missing assistant turn, split tool_results, and missing tool_result", async () => {
    const mock = createAnthropicMockServer([
      {
        blocks: [
          { type: "thinking", thinking: "" },
          { type: "tool_use", id: "c0", name: "read_file", input: { path: "a" } },
          { type: "tool_use", id: "c1", name: "read_file", input: { path: "b" } },
        ],
      },
      { blocks: [{ type: "text", text: "done" }] },
    ]);
    const u0 = { role: "user", content: [{ type: "text", text: "go" }] };
    const r0 = await post(mock.fetchImpl, baseBody([u0]));
    const sig0 = extractSig(r0.sseText!);
    const a0 = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: sig0 },
        { type: "tool_use", id: "c0", name: "read_file", input: { path: "a" } },
        { type: "tool_use", id: "c1", name: "read_file", input: { path: "b" } },
      ],
    };

    const missingTurn = await post(mock.fetchImpl, baseBody([u0]));
    expect(missingTurn.status).toBe(400);

    const missingResult = await post(mock.fetchImpl, baseBody([u0, a0, { role: "user", content: [{ type: "tool_result", tool_use_id: "c0", content: "ok" }] }]));
    expect(missingResult.status).toBe(400);

    const splitResults = await post(
      mock.fetchImpl,
      baseBody([
        u0,
        a0,
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c0", content: "ok" }, { type: "tool_result", tool_use_id: "c1", content: "ok" }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "dup" }] },
      ]),
    );
    expect(splitResults.status).toBe(400);
  });
});
