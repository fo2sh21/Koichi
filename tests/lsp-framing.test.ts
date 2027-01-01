import { describe, expect, test } from "bun:test";
import { encodeFrame, LspFrameError, LspFrameReader, MAX_FRAME_BYTES } from "../src/index/lsp/framing.ts";

describe("LSP framing", () => {
  test("round-trips a single message and multiple messages in one chunk", () => {
    const reader = new LspFrameReader();
    const first = { jsonrpc: "2.0", id: 1, result: { ok: true } };
    const second = { jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { msg: "héllo 🌍" } };
    const combined = Buffer.concat([encodeFrame(first), encodeFrame(second)]);
    expect(reader.push(combined)).toEqual([first, second]);
  });

  test("handles frames split at every single byte boundary including multi-byte UTF-8", () => {
    const reader = new LspFrameReader();
    const messages = [
      { jsonrpc: "2.0", id: 1, result: { text: "café — 日本語 🚀" } },
      { jsonrpc: "2.0", id: 2, result: { items: [1, 2, 3] } },
    ];
    const wire = Buffer.concat(messages.map((m) => encodeFrame(m)));
    const out: unknown[] = [];
    for (let i = 0; i < wire.length; i++) {
      out.push(...reader.push(wire.subarray(i, i + 1)));
    }
    expect(out).toEqual(messages);
  });

  test("accepts optional Content-Type header and case-insensitive Content-Length", () => {
    const reader = new LspFrameReader();
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), "utf8");
    const wire = Buffer.concat([
      Buffer.from(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${body.length}\r\n\r\n`),
      body,
    ]);
    expect(reader.push(wire)).toEqual([{ jsonrpc: "2.0", id: 1, result: null }]);
  });

  test("rejects missing, non-numeric, and duplicate Content-Length headers", () => {
    const cases = [
      "Content-Type: application/json\r\n\r\n{}",
      "Content-Length: abc\r\n\r\n{}",
      "Content-Length: -1\r\n\r\n{}",
      "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
      "not a header\r\n\r\n{}",
      "Content-Length: 2\n\n{}",
    ];
    for (const raw of cases) {
      const reader = new LspFrameReader();
      expect(() => reader.push(Buffer.from(raw, "utf8"))).toThrow(LspFrameError);
    }
  });

  test("rejects frames over the 4 MB limit on both encode and decode", () => {
    const reader = new LspFrameReader();
    expect(() => reader.push(Buffer.from(`Content-Length: ${MAX_FRAME_BYTES + 1}\r\n\r\n`))).toThrow(LspFrameError);
    const huge = { jsonrpc: "2.0", result: "x".repeat(MAX_FRAME_BYTES + 10) };
    expect(() => encodeFrame(huge)).toThrow(LspFrameError);
  });

  test("rejects oversized header without CRLF CRLF terminator", () => {
    const reader = new LspFrameReader();
    expect(() => reader.push(Buffer.alloc(16 * 1024 + 1, 0x41))).toThrow(LspFrameError);
  });

  test("rejects invalid UTF-8, invalid JSON, and non-object JSON payloads", () => {
    const invalidUtf8 = Buffer.concat([Buffer.from("Content-Length: 2\r\n\r\n"), Buffer.from([0xff, 0xfe])]);
    expect(() => new LspFrameReader().push(invalidUtf8)).toThrow(LspFrameError);

    const invalidJson = Buffer.from("Content-Length: 5\r\n\r\n{bad}", "utf8");
    expect(() => new LspFrameReader().push(invalidJson)).toThrow(LspFrameError);

    const arrayJson = Buffer.from("Content-Length: 2\r\n\r\n[]", "utf8");
    expect(() => new LspFrameReader().push(arrayJson)).toThrow(LspFrameError);
  });
});
