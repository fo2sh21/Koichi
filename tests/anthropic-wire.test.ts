import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { appendTranscript, decodeTranscriptItem, encodeTranscriptItem, loadTranscriptItem, scrubTranscriptItem } from "../src/core/transcript.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { anthropicMessageEvents, createAnthropicStreamParser } from "../src/providers/anthropic-wire.ts";
import { assembleResponse, buildAssistantItem } from "../src/providers/assemble.ts";
import { sseData } from "../src/providers/sse.ts";
import { createStubProvider } from "../src/providers/stub.ts";
import type { StreamEvent } from "../src/providers/types.ts";

const j = (...a: string[]) => a.join("");
const SIG = j("EqQBCgIYAh", "hf", "_abcdefgh12345", "AKIA", "ABCDEFGHIJKLMNOP");
const REDACTED = j("EmwKAhgB", "sk-", "1234567890abcdef");
const SECRET = j("ghp_", "A".repeat(24));

const STREAM_CHUNKS: unknown[] = [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-opus-5-5",
      stop_reason: null,
      usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 1 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "EqQBCgIYAh..." } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "EmwKAhgB..." } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Reading it." } },
  { type: "content_block_stop", index: 2 },
  { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } },
  { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"path":' } },
  { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '"a.ts"}' } },
  { type: "content_block_stop", index: 3 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 87 } },
  { type: "message_stop" },
];

async function* iter<T>(items: readonly T[]): AsyncIterable<T> {
  for (const item of items) yield item;
}

describe("Anthropic wire parser", () => {
  test("streaming fixture produces exact events and assembled turn", async () => {
    const parse = createAnthropicStreamParser();
    const events = STREAM_CHUNKS.flatMap((c) => parse(c));
    expect(events).toEqual([
      { type: "reasoning", field: "thinking", delta: "", block: 0, signature: "EqQBCgIYAh..." },
      { type: "reasoning", field: "redacted_thinking", delta: "", block: 1, redactedData: "EmwKAhgB..." },
      { type: "text", delta: "Reading it.", block: 2 },
      { type: "tool_call", index: 3, id: "toolu_1", name: "read_file" },
      { type: "tool_call", index: 3, argsDelta: '{"path":' },
      { type: "tool_call", index: 3, argsDelta: '"a.ts"}' },
      { type: "finish", reason: "tool_calls", rawReason: "tool_use" },
      { type: "usage", usage: { inputTokens: 4312, outputTokens: 87, cacheReadTokens: 4000, cacheWriteTokens: 300 } },
    ]);

    const assembled = await assembleResponse(iter(events), { toolNames: ["read_file"] });
    expect(assembled).toEqual({
      text: "Reading it.",
      reasoning: [
        { field: "thinking", text: "", opaque: { signature: "EqQBCgIYAh..." } },
        { field: "redacted_thinking", text: "", opaque: { redactedData: "EmwKAhgB..." } },
      ],
      toolCalls: [{ id: "toolu_1", idGenerated: false, name: "read_file", args: { path: "a.ts" } }],
      brokenCalls: [],
      order: ["thinking", "thinking", "text", "tool_use"],
      finishReason: "tool_calls",
      truncated: false,
      usage: { inputTokens: 4312, outputTokens: 87, cacheReadTokens: 4000, cacheWriteTokens: 300 },
      parsedVia: "native",
      degraded: [],
      fallbacks: [],
    });
  });

  test("non-streaming message gives the same assembled turn", async () => {
    const msg = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: "EqQBCgIYAh..." },
        { type: "redacted_thinking", data: "EmwKAhgB..." },
        { type: "text", text: "Reading it." },
        { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "a.ts" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 87 },
    };
    const parse = createAnthropicStreamParser();
    const fromStream = await assembleResponse(iter(STREAM_CHUNKS.flatMap((c) => parse(c))), { toolNames: ["read_file"] });
    const fromMessage = await assembleResponse(iter(anthropicMessageEvents(msg)), { toolNames: ["read_file"] });
    expect(fromMessage).toEqual(fromStream);
  });

  test("thinking deltas, empty thinking with no deltas, and joined text blocks keep exact block order", async () => {
    const parse = createAnthropicStreamParser();
    const chunks = [
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Let me" } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig0" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "One " } },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_stop", index: 2 },
      { type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "two" } },
      { type: "content_block_stop", index: 3 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 10 } },
    ];
    const events = chunks.flatMap((c) => parse(c));
    const assembled = await assembleResponse(iter(events), { toolNames: [] });
    expect(assembled.text).toBe("One two");
    expect(assembled.reasoning).toEqual([
      { field: "thinking", text: "Let me", opaque: { signature: "sig0" } },
      { field: "thinking", text: "" },
    ]);
    expect(assembled.order).toEqual(["thinking", "text", "thinking"]);
  });

  test("stop mapping table preserves rawReason", () => {
    const table: [string, string][] = [
      ["end_turn", "stop"],
      ["stop_sequence", "stop"],
      ["tool_use", "tool_calls"],
      ["max_tokens", "length"],
      ["model_context_window_exceeded", "length"],
      ["refusal", "content_filter"],
      ["pause_turn", "other"],
      ["mystery_reason", "other"],
    ];
    for (const [raw, mapped] of table) {
      const parse = createAnthropicStreamParser();
      expect(parse({ type: "message_delta", delta: { stop_reason: raw }, usage: { output_tokens: 1 } })).toEqual([
        { type: "finish", reason: mapped as never, rawReason: raw },
      ]);
      expect(anthropicMessageEvents({ type: "message", content: [], stop_reason: raw })).toEqual([
        { type: "finish", reason: mapped as never, rawReason: raw },
      ]);
    }
  });

  test("mid-stream errors, ping, unknown types, and non-object chunks", () => {
    const parse = createAnthropicStreamParser();
    expect(parse({ type: "ping" })).toEqual([]);
    expect(parse({ type: "unknown_future_event", foo: 1 })).toEqual([]);
    expect(parse("bad")).toEqual([
      { type: "error", kind: "malformed_response", message: "response is not a JSON object", fallbackEligible: false, attempts: 1 },
    ]);
    expect(parse(null)).toEqual([
      { type: "error", kind: "malformed_response", message: "response is not a JSON object", fallbackEligible: false, attempts: 1 },
    ]);
    expect(parse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })).toEqual([
      { type: "error", kind: "server", message: "overloaded_error: Overloaded", fallbackEligible: false, attempts: 1 },
    ]);
    expect(parse({ type: "error", error: { type: "api_error", message: "Internal" } })).toEqual([
      { type: "error", kind: "server", message: "api_error: Internal", fallbackEligible: false, attempts: 1 },
    ]);
    expect(parse({ type: "error", error: { type: "rate_limit_error", message: "Slow down" } })).toEqual([
      { type: "error", kind: "rate_limited", message: "rate_limit_error: Slow down", fallbackEligible: false, attempts: 1 },
    ]);
    expect(parse({ type: "error", error: { type: "invalid_request_error", message: "Bad field" } })).toEqual([
      { type: "error", kind: "malformed_response", message: "invalid_request_error: Bad field", fallbackEligible: false, attempts: 1 },
    ]);
  });

  test("a chunk split across SSE reads decodes and assembles identically", async () => {
    const wire = STREAM_CHUNKS.map((c) => `event: ${(c as { type: string }).type}\ndata: ${JSON.stringify(c)}\n\n`).join("");
    const bytes = new TextEncoder().encode(wire);
    const cuts: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 11) cuts.push(bytes.slice(i, i + 11));

    const parse = createAnthropicStreamParser();
    async function* eventsFromSse(): AsyncIterable<StreamEvent> {
      for await (const data of sseData(iter(cuts))) {
        for (const ev of parse(JSON.parse(data))) yield ev;
      }
    }
    const assembled = await assembleResponse(eventsFromSse(), { toolNames: ["read_file"] });
    expect(assembled.order).toEqual(["thinking", "thinking", "text", "tool_use"]);
    expect(assembled.usage?.inputTokens).toBe(4312);
    expect(assembled.toolCalls[0]?.args).toEqual({ path: "a.ts" });
  });
});

describe("stored thinking blocks and block order", () => {
  test("event log and scrubber preserve signatures, redactedData, empty thinking, and order", () => {
    const db = openLog(":memory:");
    startRun(db, "r1");
    const item = {
      kind: "assistant" as const,
      text: "ok",
      reasoning: [
        { field: "thinking" as const, text: "", opaque: { signature: SIG } },
        { field: "redacted_thinking" as const, text: "", opaque: { redactedData: REDACTED } },
      ],
      toolCalls: [{ id: "toolu_1", idGenerated: false, name: "read_file", args: { path: "a.ts" } }],
      order: ["thinking", "thinking", "text", "tool_use"] as ("thinking" | "text" | "tool_use")[],
    };

    const scrubbed = scrubTranscriptItem(item);
    expect(scrubbed.secretFound).toBe(false);
    expect(scrubbed.item).toEqual(item);

    const { stored } = appendTranscript(db, "r1", [{ source: "model", item }]);
    const loaded = loadTranscriptItem(db, stored.meta[0]!.blobRef);
    expect(loaded).toEqual(item);
    expect(decodeTranscriptItem(encodeTranscriptItem(item))).toEqual(item);

    const plain = { kind: "assistant" as const, text: "hi", reasoning: [], toolCalls: [] };
    expect(encodeTranscriptItem(plain)).toBe(JSON.stringify(plain));

    const withSecret = {
      ...item,
      reasoning: [
        { field: "thinking" as const, text: `leak ${SECRET}`, opaque: { signature: SIG } },
        { field: "redacted_thinking" as const, text: "", opaque: { redactedData: REDACTED } },
      ],
    };
    const scrubbedSecret = scrubTranscriptItem(withSecret);
    expect(scrubbedSecret.reasoningDropped).toBe(true);
    expect(scrubbedSecret.item).toEqual({
      ...item,
      reasoning: [
        { field: "thinking", text: "", dropped: "secret" },
        { field: "redacted_thinking", text: "", opaque: { redactedData: REDACTED } },
      ],
    });
    db.close();
  });

  test("provider-turn stores echoed broken calls in response block order alongside order", async () => {
    const events: StreamEvent[] = [
      { type: "reasoning", field: "thinking", delta: "", block: 0, signature: "sig_0" },
      { type: "tool_call", index: 1, id: "bad_1", name: "read_file", argsDelta: "{bad" },
      { type: "text", delta: "Retrying", block: 2 },
      { type: "tool_call", index: 3, id: "good_1", name: "read_file", argsDelta: '{"path":"a.txt"}' },
      { type: "finish", reason: "tool_calls", rawReason: "tool_use" },
    ];
    const assembled = await assembleResponse(iter(events), { toolNames: ["read_file"] });
    expect(assembled.order).toEqual(["thinking", "text", "tool_use"]);
    const built = buildAssistantItem({ ...assembled });
    expect(built.toolCalls.map((c) => c.id)).toEqual(["bad_1", "good_1"]);
    expect(built.order).toEqual(["thinking", "tool_use", "text", "tool_use"]);

    const dir = mkdtempSync(join(tmpdir(), "lma-n1-"));
    try {
      const root = join(dir, "proj");
      const stateDir = join(dir, "state");
      mkdirSync(root, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      const db = openLog(":memory:");
      const provider = createStubProvider([
        events,
        [
          { type: "text", delta: "done", block: 0 },
          { type: "finish", reason: "stop", rawReason: "end_turn" },
        ],
      ]);
      const graph: GraphManifestSpec = {
        id: "n1-mixed",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "loop-1",
        nodes: [
          { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 5, terminationCondition: { op: "eq", path: "done", value: true } },
          { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "loop-1", to: "stop-1" }],
      };
      const out = await runGraph(db, "mixed-order", graph, { mode: "build", projectRoot: root, stateDir, provider });
      expect(out.status).toBe("succeeded");
      const assistants = projectedTranscript(db, "mixed-order")
        .map((r) => loadTranscriptItem(db, r.blob_ref))
        .filter((i) => i.kind === "assistant");
      expect(assistants[0]).toMatchObject({
        text: "Retrying",
        reasoning: [{ field: "thinking", text: "", opaque: { signature: "sig_0" } }],
        order: ["thinking", "tool_use", "text", "tool_use"],
      });
      expect(assistants[0]!.kind === "assistant" && assistants[0]!.toolCalls.map((c) => c.id)).toEqual(["bad_1", "good_1"]);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
