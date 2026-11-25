export const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;

export type FramingErrorCode = "line_too_long" | "invalid_json" | "invalid_jsonrpc";

export interface FramingError {
  code: FramingErrorCode;
  message: string;
}

export type DecodeResult = { ok: true; message: unknown } | { ok: false; error: FramingError };

export function encodeMessage(msg: unknown): string {
  return JSON.stringify(msg) + "\n";
}

export interface LineDecoder {
  push(chunk: string | Uint8Array): DecodeResult[];
  flush(): DecodeResult[];
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out: Uint8Array = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function isJsonRpcObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record["jsonrpc"] !== "2.0") return false;
  if (typeof record["method"] === "string") return true;
  if ("result" in record || "error" in record) return "id" in record;
  return false;
}

function decodeLine(lineBytes: Uint8Array): DecodeResult {
  let text = textDecoder.decode(lineBytes);
  if (text.endsWith("\r")) text = text.slice(0, -1);
  if (text.length === 0) return { ok: false, error: { code: "invalid_jsonrpc", message: "empty line" } };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: { code: "invalid_json", message: "line is not valid JSON" } };
  }
  if (!isJsonRpcObject(parsed)) {
    return { ok: false, error: { code: "invalid_jsonrpc", message: "line is not a JSON-RPC 2.0 message object" } };
  }
  return { ok: true, message: parsed };
}

export function createLineDecoder(options?: { maxLineBytes?: number }): LineDecoder {
  const max = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  if (!Number.isInteger(max) || max < 1) throw new RangeError("maxLineBytes must be a positive integer");
  let pending: Uint8Array = new Uint8Array(0);
  let dropping = false;
  function drainLines(allowPartial: boolean): DecodeResult[] {
    const out: DecodeResult[] = [];
    for (;;) {
      const newline = pending.indexOf(10);
      if (newline < 0) break;
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (dropping) {
        dropping = false;
        continue;
      }
      if (line.length > max) {
        out.push({ ok: false, error: { code: "line_too_long", message: "line exceeds maxLineBytes" } });
        continue;
      }
      const decoded = decodeLine(line);
      if (decoded.ok || decoded.error.code !== "invalid_jsonrpc" || decoded.error.message !== "empty line") {
        out.push(decoded);
      }
    }
    if (pending.length > max && !dropping) {
      pending = new Uint8Array(0);
      dropping = true;
      out.push({ ok: false, error: { code: "line_too_long", message: "line exceeds maxLineBytes" } });
    }
    if (allowPartial && !dropping && pending.length > 0) {
      const line = pending;
      pending = new Uint8Array(0);
      if (line.length > max) {
        out.push({ ok: false, error: { code: "line_too_long", message: "line exceeds maxLineBytes" } });
      } else {
        const decoded = decodeLine(line);
        if (decoded.ok || decoded.error.message !== "empty line") out.push(decoded);
      }
    }
    if (allowPartial) dropping = false;
    return out;
  }
  return {
    push(chunk: string | Uint8Array): DecodeResult[] {
      pending = concatBytes(pending, typeof chunk === "string" ? textEncoder.encode(chunk) : chunk);
      return drainLines(false);
    },
    flush(): DecodeResult[] {
      return drainLines(true);
    },
  };
}
