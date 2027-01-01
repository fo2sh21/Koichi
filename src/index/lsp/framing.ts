export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;
const HEADER_END = Buffer.from("\r\n\r\n");

export class LspFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LspFrameError";
  }
}

export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  if (body.length > MAX_FRAME_BYTES) {
    throw new LspFrameError(`message exceeds ${MAX_FRAME_BYTES} byte limit`);
  }
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
  return Buffer.concat([header, body]);
}

function parseContentLength(headerText: string): number {
  let contentLength: number | null = null;
  const lines = headerText.split("\r\n");
  for (const line of lines) {
    if (line.length === 0) throw new LspFrameError("empty header line in LSP frame");
    if (line.includes("\n") || line.includes("\r")) throw new LspFrameError("malformed header line ending in LSP frame");
    const colon = line.indexOf(":");
    if (colon <= 0) throw new LspFrameError("malformed header line in LSP frame");
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (!/^[a-z0-9-]+$/.test(name)) throw new LspFrameError(`invalid header name in LSP frame: ${name}`);
    if (name === "content-length") {
      if (contentLength !== null) throw new LspFrameError("duplicate Content-Length header in LSP frame");
      if (!/^\d+$/.test(value)) throw new LspFrameError(`invalid Content-Length header: ${value}`);
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) throw new LspFrameError(`invalid Content-Length header: ${value}`);
      if (parsed > MAX_FRAME_BYTES) throw new LspFrameError(`frame exceeds ${MAX_FRAME_BYTES} byte limit`);
      contentLength = parsed;
    }
  }
  if (contentLength === null) throw new LspFrameError("missing Content-Length header in LSP frame");
  return contentLength;
}

export class LspFrameReader {
  private buf: Buffer = Buffer.alloc(0);
  private pendingLength: number | null = null;
  private readonly maxBytes: number;
  private readonly utf8 = new TextDecoder("utf-8", { fatal: true });

  constructor(maxBytes: number = MAX_FRAME_BYTES) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer | Uint8Array): unknown[] {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (incoming.length > 0) {
      this.buf = this.buf.length === 0 ? Buffer.from(incoming) : Buffer.concat([this.buf, incoming]);
    }
    const messages: unknown[] = [];
    for (;;) {
      if (this.pendingLength === null) {
        const end = this.buf.indexOf(HEADER_END);
        if (end < 0) {
          if (this.buf.length > MAX_HEADER_BYTES) {
            this.reset();
            throw new LspFrameError(`header exceeds ${MAX_HEADER_BYTES} byte limit`);
          }
          const bareLf = this.buf.indexOf(0x0a);
          if (bareLf >= 0 && (bareLf === 0 || this.buf[bareLf - 1] !== 0x0d)) {
            this.reset();
            throw new LspFrameError("malformed header line ending in LSP frame");
          }
          return messages;
        }
        if (end > MAX_HEADER_BYTES) {
          this.reset();
          throw new LspFrameError(`header exceeds ${MAX_HEADER_BYTES} byte limit`);
        }
        const headerText = this.buf.subarray(0, end).toString("latin1");
        let length: number;
        try {
          length = parseContentLength(headerText);
        } catch (err) {
          this.reset();
          throw err;
        }
        if (length > this.maxBytes) {
          this.reset();
          throw new LspFrameError(`frame exceeds ${this.maxBytes} byte limit`);
        }
        this.pendingLength = length;
        this.buf = this.buf.subarray(end + HEADER_END.length);
      }
      if (this.buf.length < this.pendingLength) return messages;
      const bodyBytes = this.buf.subarray(0, this.pendingLength);
      this.buf = this.buf.subarray(this.pendingLength);
      this.pendingLength = null;
      let text: string;
      try {
        text = this.utf8.decode(bodyBytes);
      } catch {
        this.reset();
        throw new LspFrameError("invalid UTF-8 in LSP frame body");
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.reset();
        throw new LspFrameError("invalid JSON in LSP frame body");
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        this.reset();
        throw new LspFrameError("LSP frame message must be a JSON object");
      }
      messages.push(parsed);
    }
  }

  private reset(): void {
    this.buf = Buffer.alloc(0);
    this.pendingLength = null;
  }
}
