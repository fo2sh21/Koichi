import { describe, test, expect } from "bun:test";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { PROTOCOL_VERSION, negotiate } from "../src/protocol/version.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";

const request = { jsonrpc: "2.0", id: 1, method: "status.get", params: { sessionId: "s-1" } };
const notification = { jsonrpc: "2.0", method: "delta", params: { sessionId: "s-1" } };

describe("encodeMessage", () => {
  test("emits one newline-terminated line", () => {
    const line = encodeMessage(request);
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1).includes("\n")).toBe(false);
    expect(JSON.parse(line)).toEqual(request);
  });
});

describe("line decoder", () => {
  test("decodes a whole message in one chunk", () => {
    const decoder = createLineDecoder();
    expect(decoder.push(encodeMessage(request))).toEqual([{ ok: true, message: request }]);
  });
  test("reassembles a message split across chunks", () => {
    const decoder = createLineDecoder();
    const line = encodeMessage(request);
    const cut = Math.floor(line.length / 2);
    expect(decoder.push(line.slice(0, cut))).toEqual([]);
    expect(decoder.push(line.slice(cut))).toEqual([{ ok: true, message: request }]);
  });
  test("handles CRLF line endings", () => {
    const decoder = createLineDecoder();
    const raw = JSON.stringify(request) + "\r\n";
    expect(decoder.push(raw)).toEqual([{ ok: true, message: request }]);
  });
  test("skips empty lines", () => {
    const decoder = createLineDecoder();
    const raw = "\n" + encodeMessage(request) + "\n\r\n" + encodeMessage(notification);
    expect(decoder.push(raw)).toEqual([
      { ok: true, message: request },
      { ok: true, message: notification },
    ]);
  });
  test("rejects invalid JSON", () => {
    const decoder = createLineDecoder();
    const out = decoder.push("{oops\n");
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({ ok: false, error: { code: "invalid_json", message: "line is not valid JSON" } });
  });
  test("rejects non JSON-RPC objects", () => {
    const decoder = createLineDecoder();
    for (const bad of ['[1,2]\n', '"hi"\n', '{"jsonrpc":"1.0","method":"x"}\n', '{"id":1}\n']) {
      const out = decoder.push(bad);
      expect(out).toHaveLength(1);
      const first = out[0]!;
      expect(first.ok).toBe(false);
      if (!first.ok) expect(first.error.code).toBe("invalid_jsonrpc");
    }
  });
  test("rejects an oversized line and recovers on the next line", () => {
    const small = { jsonrpc: "2.0", id: 1, method: "m" };
    const smallLine = encodeMessage(small);
    const decoder = createLineDecoder({ maxLineBytes: smallLine.length - 1 });
    expect(JSON.stringify(request).length).toBeGreaterThan(smallLine.length - 1);
    const out = decoder.push(encodeMessage(request));
    expect(out).toHaveLength(1);
    expect(out[0]).toEqual({
      ok: false,
      error: { code: "line_too_long", message: "line exceeds maxLineBytes" },
    });
    expect(decoder.push(smallLine)).toEqual([{ ok: true, message: small }]);
  });
  test("rejects a line that grows past the limit without a newline", () => {
    const decoder = createLineDecoder({ maxLineBytes: 32 });
    const small = { jsonrpc: "2.0", method: "m" };
    const out = decoder.push("0123456789abcdef0123456789abcdef0123");
    expect(out).toHaveLength(1);
    expect(out[0]!.ok).toBe(false);
    expect(decoder.push("\n" + encodeMessage(small))).toEqual([{ ok: true, message: small }]);
  });
  test("keeps dropping an oversized line across many chunks with one error", () => {
    const decoder = createLineDecoder({ maxLineBytes: 32 });
    const small = { jsonrpc: "2.0", method: "m" };
    const errors = [];
    for (let i = 0; i < 50; i++) errors.push(...decoder.push("x".repeat(40)));
    expect(errors).toHaveLength(1);
    expect(decoder.push("tail\n" + encodeMessage(small))).toEqual([{ ok: true, message: small }]);
    expect(decoder.flush()).toEqual([]);
  });
  test("reassembles multibyte characters split across byte chunks", () => {
    const decoder = createLineDecoder();
    const msg = { jsonrpc: "2.0", id: "a-1", method: "prompt", params: { sessionId: "s-1", text: "héllo wörld" } };
    const bytes = new TextEncoder().encode(encodeMessage(msg));
    const results = [];
    for (let i = 0; i < bytes.length; i += 1) {
      results.push(...decoder.push(bytes.slice(i, i + 1)));
    }
    expect(results).toEqual([{ ok: true, message: msg }]);
  });
  test("flush parses a trailing line without a newline", () => {
    const decoder = createLineDecoder();
    expect(decoder.push(JSON.stringify(request))).toEqual([]);
    expect(decoder.flush()).toEqual([{ ok: true, message: request }]);
    expect(decoder.flush()).toEqual([]);
  });
  test("rejects a non-positive limit", () => {
    expect(() => createLineDecoder({ maxLineBytes: 0 })).toThrow(RangeError);
  });
});

describe("version negotiation", () => {
  test("overlaps accept version 1", () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(negotiate({ min: 1, max: 1 })).toEqual({ ok: true, version: 1 });
    expect(negotiate({ min: 0, max: 5 })).toEqual({ ok: true, version: 1 });
  });
  test("disjoint ranges fail with version_mismatch", () => {
    expect(negotiate({ min: 2, max: 3 })).toEqual({ ok: false, reason: "version_mismatch" });
    expect(negotiate({ min: 0, max: 0 })).toEqual({ ok: false, reason: "version_mismatch" });
  });
  test("inverted ranges fail with invalid_range", () => {
    expect(negotiate({ min: 3, max: 1 })).toEqual({ ok: false, reason: "invalid_range" });
  });
});

describe("error codes", () => {
  test("harness codes sit in the server-error band", () => {
    for (const name of ["unauthorized", "forbidden_scope", "not_found", "conflict", "invalid_state", "version_mismatch", "rate_limited", "internal"] as const) {
      expect(ERROR_CODES[name]).toBeLessThanOrEqual(-32000);
      expect(ERROR_CODES[name]).toBeGreaterThanOrEqual(-32099);
    }
    expect(ERROR_CODES.method_not_found).toBe(-32601);
    expect(ERROR_CODES.invalid_params).toBe(-32602);
  });
});
