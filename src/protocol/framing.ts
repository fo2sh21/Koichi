const LARGEST_SCHEMA_STRING_BYTES = 4 * 1024 * 1024;
const LINE_OVERHEAD_MARGIN_BYTES = 1024 * 1024;
export const DEFAULT_MAX_LINE_BYTES = LARGEST_SCHEMA_STRING_BYTES + LINE_OVERHEAD_MARGIN_BYTES;

const OVERSIZE_HEAD_BYTES = 512;

export interface LineDecoderOptions {
  maxLineBytes?: number;
  onOversizeLine?: (head: Uint8Array, byteLength: number) => void;
}

export type FramingErrorCode = "line_too_long" | "invalid_json" | "invalid_jsonrpc";

export interface FramingError {
  code: FramingErrorCode;
  message: string;
}

export type DecodeResult = { ok: true; message: unknown } | { ok: false; error: FramingError };

export interface LineDecoder {
  push(chunk: string | Uint8Array): DecodeResult[];
  flush(): DecodeResult[];
}

export function encodeMessage(msg: unknown): string {
  return JSON.stringify(msg) + "\n";
}

const OVERSIZE_ID_VALUE = /^\s*:\s*("(?:[^"\\]|\\.){0,256}"|-?\d+)\s*[,}]/;

function topLevelIdValue(text: string): string | undefined {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (j >= text.length) return undefined;
      if (depth === 1 && text.slice(i, j + 1) === '"id"') {
        const m = OVERSIZE_ID_VALUE.exec(text.slice(j + 1));
        if (m !== null) return m[1];
      }
      i = j;
    } else if (ch === "{" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === "]") {
      depth--;
    }
  }
  return undefined;
}

export function extractOversizeId(head: Uint8Array): string | number | null | undefined {
  let text: string;
  try {
    text = textDecoder.decode(head);
  } catch {
    return undefined;
  }
  const raw = topLevelIdValue(text);
  if (raw === undefined) return undefined;
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      return undefined;
    }
  }
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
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

function decodeLine(lineBytes: Uint8Array): DecodeResult | null {
  let text = textDecoder.decode(lineBytes);
  if (text.endsWith("\r")) text = text.slice(0, -1);
  if (text.trim().length === 0) return null;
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

export function createLineDecoder(options?: LineDecoderOptions): LineDecoder {
  const max = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  if (!Number.isInteger(max) || max < 1) throw new RangeError("maxLineBytes must be a positive integer");
  const notify = options?.onOversizeLine;
  function headOf(line: Uint8Array): Uint8Array {
    return line.slice(0, Math.min(line.length, OVERSIZE_HEAD_BYTES));
  }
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
        notify?.(headOf(line), line.length);
        out.push({ ok: false, error: { code: "line_too_long", message: "line exceeds maxLineBytes" } });
        continue;
      }
      const decoded = decodeLine(line);
      if (decoded) out.push(decoded);
    }
    if (dropping) {
      pending = new Uint8Array(0);
    } else if (pending.length > max) {
      const length = pending.length;
      notify?.(headOf(pending), length);
      pending = new Uint8Array(0);
      dropping = true;
      out.push({ ok: false, error: { code: "line_too_long", message: "line exceeds maxLineBytes" } });
    }
    if (allowPartial && !dropping && pending.length > 0) {
      const line = pending;
      pending = new Uint8Array(0);
      if (line.length > max) {
        notify?.(headOf(line), line.length);
        out.push({ ok: false, error: { code: "line_too_long", message: "line exceeds maxLineBytes" } });
      } else {
        const decoded = decodeLine(line);
        if (decoded) out.push(decoded);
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
