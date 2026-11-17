import { describe, test, expect } from "bun:test";
import { assembleResponse } from "../src/providers/assemble.ts";
import { backoffMs, classifyHttp, retryAfterMs } from "../src/providers/errors.ts";
import { parseToolCalls, type ParseInput } from "../src/providers/parse-tools.ts";
import { newSessionId } from "../src/providers/profiles.ts";
import { sseData } from "../src/providers/sse.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { StreamEvent } from "../src/providers/types.ts";

const base: ParseInput = { content: "", reasoningTexts: [], nativeCalls: [], finishReason: "stop", toolNames: ["read_file", "write_file"] };
const p = (over: Partial<ParseInput>) => parseToolCalls({ ...base, ...over });
const seeded = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed / 2 ** 31;
};

describe("parser fallback order", () => {
  test("native calls win; string and object arguments both work; ids kept", () => {
    const r = p({
      content: '<tool_call>{"name":"write_file","arguments":{}}</tool_call>',
      nativeCalls: [
        { index: 1, id: "b", name: "read_file", args: { path: "y" } },
        { index: 0, id: "a", name: "read_file", args: '{"path":"x"}' },
      ],
      finishReason: "tool_calls",
    });
    expect(r.parsedVia).toBe("native");
    expect(r.calls).toEqual([
      { id: "a", idGenerated: false, name: "read_file", args: { path: "x" } },
      { id: "b", idGenerated: false, name: "read_file", args: { path: "y" } },
    ]);
  });

  test("<tool_call> in content, then in the reasoning field", () => {
    expect(p({ content: 'ok <tool_call>{"name":"read_file","arguments":{"path":"a"}}</tool_call>' }).parsedVia).toBe("xml_content");
    const r = p({ reasoningTexts: ['thinking <tool_call>{"name":"read_file","arguments":"{\\"path\\":\\"a\\"}"}</tool_call>'] });
    expect(r.parsedVia).toBe("xml_reasoning");
    expect(r.calls).toEqual([{ id: "gen_0", idGenerated: true, name: "read_file", args: { path: "a" } }]);
  });

  test("[TOOL_REQUEST] blocks", () => {
    const r = p({ content: '[TOOL_REQUEST]{"name":"read_file","arguments":{"path":"a"}}[END_TOOL_REQUEST]' });
    expect(r.parsedVia).toBe("tool_request");
    expect(r.calls[0].name).toBe("read_file");
  });

  test("fenced JSON, then bare JSON, only for an offered tool", () => {
    expect(p({ content: 'Here:\n```json\n{"name":"read_file","arguments":{"path":"a"}}\n```' }).parsedVia).toBe("fenced_json");
    expect(p({ content: '{"tool":"read_file","args":{"path":"a"}}' }).parsedVia).toBe("bare_json");
    expect(p({ content: '[{"name":"read_file","arguments":{"path":"a"}},{"name":"write_file","arguments":{"path":"b","content":"x"}}]' }).calls).toHaveLength(2);
  });

  test("a JSON final answer naming no offered tool stays an answer", () => {
    for (const content of ['{"name":"Alice","age":3}', '```json\n{"name":"rm_rf","arguments":{}}\n```', '{"result":"done"}']) {
      const r = p({ content });
      expect(r.parsedVia).toBe("none");
      expect(r.calls).toEqual([]);
    }
  });

  test("explicit markers keep an unknown tool as a call, so the gateway denies it visibly", () => {
    expect(p({ content: '<tool_call>{"name":"delete_all","arguments":{}}</tool_call>' }).calls[0].name).toBe("delete_all");
  });

  test("broken calls carry their id and reason; a missing id is generated and marked", () => {
    const r = p({
      nativeCalls: [
        { index: 0, name: "read_file", args: "{not json" },
        { index: 1, id: "c2", args: "{}" },
        { index: 2, id: "c3", name: "read_file", args: "[1]" },
      ],
      finishReason: "tool_calls",
    });
    expect(r.calls).toEqual([]);
    expect(r.broken.map((b) => [b.id, b.idGenerated, b.name])).toEqual([
      ["gen_0", true, "read_file"],
      ["c2", false, undefined],
      ["c3", false, "read_file"],
    ]);
  });

  test("finish_reason length with a partial last call is a truncation, not a parse error", () => {
    const r = p({
      nativeCalls: [
        { index: 0, id: "a", name: "read_file", args: '{"path":"x"}' },
        { index: 1, id: "b", name: "write_file", args: '{"path":"y","cont' },
      ],
      finishReason: "length",
    });
    expect(r.truncatedCall).toBe(true);
    expect(r.broken).toEqual([]);
    expect(r.calls.map((c) => c.id)).toEqual(["a"]);
    expect(p({ content: '<tool_call>{"name":"read_file","argu', finishReason: "length" }).truncatedCall).toBe(true);
  });
});

describe("assembly", () => {
  async function* events(list: StreamEvent[]) {
    for (const e of list) yield e;
  }

  test("deltas join; streamed tool-call arguments assemble per index; empty reasoning is kept", async () => {
    const r = await assembleResponse(
      events([
        { type: "reasoning", field: "reasoning_content", delta: "" },
        { type: "text", delta: "Look" },
        { type: "text", delta: "ing" },
        { type: "tool_call", index: 0, id: "c1", name: "read_file", argsDelta: '{"pa' },
        { type: "tool_call", index: 0, argsDelta: 'th":"a"}' },
        { type: "finish", reason: "tool_calls" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 4 } },
      ]),
      { toolNames: ["read_file"] },
    );
    expect(r.text).toBe("Looking");
    expect(r.reasoning).toEqual([{ field: "reasoning_content", text: "" }]);
    expect(r.toolCalls).toEqual([{ id: "c1", idGenerated: false, name: "read_file", args: { path: "a" } }]);
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 4 });
    expect(r.truncated).toBe(false);
  });

  test("length is never a completed answer", async () => {
    const r = await assembleResponse(events([{ type: "text", delta: "half an ans" }, { type: "finish", reason: "length" }]), { toolNames: [] });
    expect(r.finishReason).toBe("length");
    expect(r.truncated).toBe(true);
  });

  test("an error event yields no tool calls", async () => {
    const r = await assembleResponse(
      events([
        { type: "tool_call", index: 0, id: "c", name: "read_file", args: {} },
        { type: "error", kind: "network", message: "reset", fallbackEligible: false, attempts: 1 },
      ]),
      { toolNames: ["read_file"] },
    );
    expect(r.error?.kind).toBe("network");
    expect(r.toolCalls).toEqual([]);
  });
});

describe("SSE decoding", () => {
  async function* chunks(parts: Uint8Array[]) {
    for (const c of parts) yield c;
  }
  const collect = async (parts: Uint8Array[]) => {
    const out: string[] = [];
    for await (const d of sseData(chunks(parts))) out.push(d);
    return out;
  };

  test("lines split across chunks, CRLF split across chunks, a character split mid-bytes", async () => {
    const all = new TextEncoder().encode('data: {"t":"é→"}\r\n\r\n: comment\n\ndata: [DONE]\n\n');
    const expected = ['{"t":"é→"}', "[DONE]"];
    for (let cut = 1; cut < all.length; cut++) {
      expect(await collect([all.slice(0, cut), all.slice(cut)])).toEqual(expected);
    }
    expect(await collect([...all].map((b) => new Uint8Array([b])))).toEqual(expected);
  });

  test("a last event with no trailing blank line is still delivered", async () => {
    expect(await collect([new TextEncoder().encode("data: x")])).toEqual(["x"]);
  });
});

describe("error classification (#12d)", () => {
  test("fatal vs transient by status", () => {
    const c = (s: number, b = "") => [classifyHttp(s, b).kind, classifyHttp(s, b).transient];
    expect(c(400)).toEqual(["bad_request", false]);
    expect(c(401)).toEqual(["auth", false]);
    expect(c(402)).toEqual(["spend_limit", false]);
    expect(c(403)).toEqual(["auth", false]);
    expect(c(408)).toEqual(["timeout", true]);
    expect(c(429)).toEqual(["rate_limited", true]);
    expect(c(500)).toEqual(["server", true]);
    expect(c(529)).toEqual(["server", true]);
    expect(c(404)).toEqual(["unsupported", false]);
    expect(c(400, '{"error":{"message":"model_not_found"}}')).toEqual(["unsupported", false]);
  });

  test("a 429 that reports a spend or prepay limit is fatal", () => {
    for (const body of ['{"error":{"type":"enforced_spend_limit_reached"}}', "prepay balance exhausted", "insufficient_quota"]) {
      expect(classifyHttp(429, body)).toEqual({ kind: "spend_limit", transient: false, fallbackEligible: false });
    }
  });

  test("config errors never fall back; outages and unsupported models may", () => {
    expect(classifyHttp(401, "").fallbackEligible).toBe(false);
    expect(classifyHttp(400, "bad field").fallbackEligible).toBe(false);
    expect(classifyHttp(503, "").fallbackEligible).toBe(true);
    expect(classifyHttp(404, "").fallbackEligible).toBe(true);
  });

  test("full jitter stays under the ceiling; Retry-After is a floor, capped", () => {
    const opts = { baseMs: 100, capMs: 5000, random: seeded(7) };
    for (let a = 0; a < 8; a++) {
      const d = backoffMs(a, opts);
      expect(d).toBeGreaterThanOrEqual(0);
      expect(d).toBeLessThanOrEqual(Math.min(5000, 100 * 2 ** a));
    }
    expect(backoffMs(0, { ...opts, random: () => 0 }, 2000)).toBe(2000);
    expect(backoffMs(0, { ...opts, random: () => 0 }, 999_999)).toBe(5000);
    expect(retryAfterMs("3", 0)).toBe(3000);
    expect(retryAfterMs("Thu, 01 Jan 1970 00:00:10 GMT", 4000)).toBe(6000);
    expect(retryAfterMs("soon", 0)).toBeUndefined();
  });
});

describe("stub provider and session ids", () => {
  test("replays scripted turns in order and records every request", async () => {
    const stub = createStubProvider([stubTurn({ calls: [{ id: "c", name: "read_file", args: { path: "a" } }] }), stubTurn({ text: "done" })]);
    const sig = new AbortController().signal;
    const req = (n: number) => ({ body: { n }, toolNames: ["read_file"] });
    const a = await assembleResponse(stub.send(req(1), sig), { toolNames: ["read_file"] });
    const b = await assembleResponse(stub.send(req(2), sig), { toolNames: ["read_file"] });
    expect(a.toolCalls[0].name).toBe("read_file");
    expect(a.finishReason).toBe("tool_calls");
    expect(b.text).toBe("done");
    expect(stub.requests.map((r) => r.body)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  test("session id is opaque, 32 hex chars, and deterministic under an injected random", () => {
    expect(newSessionId(seeded(1))).toBe(newSessionId(seeded(1)));
    expect(newSessionId(seeded(1))).not.toBe(newSessionId(seeded(2)));
    expect(newSessionId(seeded(3))).toMatch(/^[0-9a-f]{32}$/);
  });
});
