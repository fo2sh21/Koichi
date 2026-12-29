import type http from "node:http";
import type { Readable, Transform } from "node:stream";
import zlib from "node:zlib";

const EMPTY_BYTES = new Uint8Array(0);

export class GrowingBytes {
  private buf: Uint8Array<ArrayBuffer> = EMPTY_BYTES;
  private len = 0;

  get length(): number {
    return this.len;
  }

  get capacity(): number {
    return this.buf.byteLength;
  }

  append(chunk: Uint8Array, limit: number): boolean {
    const needed = this.len + chunk.byteLength;
    if (needed > limit) return false;
    if (needed > this.buf.byteLength) {
      let next = this.buf.byteLength === 0 ? 256 : this.buf.byteLength * 2;
      if (next > limit) next = limit;
      if (next < needed) next = needed;
      const grown = new Uint8Array(next);
      if (this.len > 0) grown.set(this.buf.subarray(0, this.len), 0);
      this.buf = grown;
    }
    if (chunk.byteLength > 0) this.buf.set(chunk, this.len);
    this.len = needed;
    return true;
  }

  bytes(): Uint8Array<ArrayBuffer> {
    return this.buf.subarray(0, this.len);
  }

  toBuffer(): Buffer {
    return Buffer.from(this.buf.buffer, 0, this.len);
  }
}

export function makeAbortError(): DOMException {
  return new DOMException("Request aborted.", "AbortError");
}

export async function readResponseBytes(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = new GrowingBytes();
  const reader = response.body?.getReader();
  if (!reader) return bytes.bytes();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });
  try {
    while (bytes.length < maxBytes) {
      const result = await Promise.race([reader.read(), timeout]);
      if (result === null || result.done) break;
      const remaining = maxBytes - bytes.length;
      const chunk = result.value.byteLength > remaining ? result.value.subarray(0, remaining) : result.value;
      bytes.append(chunk, maxBytes);
      if (chunk.byteLength < result.value.byteLength) break;
    }
  } catch {
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    void reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {}
  }
  return bytes.bytes();
}

export function createDecoders(encodingHeader: string | null): Transform[] | null {
  if (!encodingHeader) return null;
  const encodings = encodingHeader
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== "identity");
  if (encodings.length === 0) return null;
  if (encodings.length > 2) {
    throw new Error("The response uses too many content encodings.");
  }

  const decoders: Transform[] = [];
  for (let i = encodings.length - 1; i >= 0; i--) {
    const enc = encodings[i]!;
    if (enc === "gzip" || enc === "x-gzip") {
      decoders.push(zlib.createGunzip({ flush: zlib.constants.Z_SYNC_FLUSH }));
    } else if (enc === "deflate") {
      decoders.push(zlib.createInflate({ flush: zlib.constants.Z_SYNC_FLUSH }));
    } else if (enc === "br") {
      decoders.push(zlib.createBrotliDecompress({ flush: zlib.constants.BROTLI_OPERATION_FLUSH }));
    } else {
      return null;
    }
  }
  return decoders;
}

export function buildBodyStream(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  decoders: Transform[],
  host: string,
  signal: AbortSignal | undefined,
): ReadableStream<Uint8Array> {
  const pipeline: Readable[] = [res, ...decoders];
  for (let i = 0; i < decoders.length; i++) {
    pipeline[i]!.pipe(decoders[i]!);
  }
  const source: Readable = decoders.length > 0 ? decoders[decoders.length - 1]! : res;

  let finished = false;
  let reading = false;
  let onData: ((chunk: Buffer) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onClose: (() => void) | undefined;
  let onResClose: (() => void) | undefined;
  let onAborted: (() => void) | undefined;
  let onAbort: (() => void) | undefined;
  const errorHandlers: Array<{ stream: Readable; fn: () => void }> = [];

  const detach = () => {
    signal?.removeEventListener("abort", onAbort!);
    if (onData) source.removeListener("data", onData);
    if (onEnd) source.removeListener("end", onEnd);
    if (onClose) source.removeListener("close", onClose);
    if (onResClose) res.removeListener("close", onResClose);
    if (onAborted) res.removeListener("aborted", onAborted);
    for (const { stream, fn } of errorHandlers) {
      stream.removeListener("error", fn);
      // Keep a no-op error listener after detach so destroying the stream cannot raise an uncaught error.
      stream.on("error", () => {});
    }
  };

  const destroyAll = () => {
    for (let i = pipeline.length - 1; i >= 0; i--) {
      const s = pipeline[i]!;
      if (!s.destroyed) s.destroy();
    }
    if (req.socket && !req.socket.destroyed) req.socket.destroy();
    if (!req.destroyed) req.destroy();
  };

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        const fail = (err: Error) => {
          if (finished) return;
          finished = true;
          detach();
          destroyAll();
          try {
            controller.error(err);
          } catch {}
        };

        const close = () => {
          if (finished) return;
          finished = true;
          detach();
          try {
            controller.close();
          } catch {}
        };

        onData = (chunk: Buffer) => {
          if (finished) return;
          // Copy out of Node's pooled Buffer slab so callers never share or retain it.
          const copy = new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
          controller.enqueue(copy);
          if ((controller.desiredSize ?? 0) <= 0) {
            reading = false;
            source.pause();
          }
        };

        onEnd = close;
        onAborted = () => fail(new Error(`Connection to ${host} closed unexpectedly.`));
        onClose = () => {
          if (finished) return;
          const cleanEnd = source === res ? res.complete : source.readableEnded;
          if (cleanEnd) close();
          else fail(new Error(`Connection to ${host} closed unexpectedly.`));
        };
        onResClose = () => {
          if (finished || source === res || res.complete) return;
          fail(new Error(`Connection to ${host} closed unexpectedly.`));
        };
        onAbort = () => fail(makeAbortError());

        for (const stream of pipeline) {
          const fn = () => fail(new Error(`Reading response from ${host} failed.`));
          errorHandlers.push({ stream, fn });
          stream.on("error", fn);
        }

        if (signal?.aborted) {
          onAbort();
          return;
        }

        signal?.addEventListener("abort", onAbort, { once: true });
        res.on("aborted", onAborted);
        if (source !== res) res.on("close", onResClose);
        source.on("data", onData);
        source.pause();
        source.on("end", onEnd);
        source.on("close", onClose);
      },
      pull() {
        if (finished || reading) return;
        reading = true;
        source.resume();
      },
      cancel() {
        if (finished) return;
        finished = true;
        detach();
        destroyAll();
      },
    },
    { highWaterMark: 1 },
  );
}
