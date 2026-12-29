import { isPlainObject } from "./listing.ts";

export const DEFAULT_MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_QUEUED_BYTES = 32 * 1024 * 1024;
export const MAX_ERROR_BODY_BYTES = 64 * 1024;
export const MAX_NOTIFICATIONS_PER_CALL = 100_000;
const NOTIFICATIONS_PASSED_PER_SECOND = 200;
const MAX_NOTIFICATIONS_PER_SECOND = 10_000;
const MAX_CONSECUTIVE_BAD_EVENTS = 20;

export interface StreamHooks {
  maxMessageBytes: number;
  maxQueuedBytes: number;
  isClosed(): boolean;
  onBytes(count: number): void;
  onFatal(reason: string): void;
  cleanError(err: unknown): Error;
  trackReader(reader: ReadableStreamDefaultReader<Uint8Array>): () => void;
}

export class NotificationLimiter {
  private windowStart = Date.now();
  private inWindow = 0;
  private progressPassed = false;
  private inCall = 0;
  private activeCalls = 0;

  beginCall(): void {
    if (this.activeCalls === 0) this.inCall = 0;
    this.activeCalls++;
  }

  endCall(): void {
    if (this.activeCalls > 0) this.activeCalls--;
    if (this.activeCalls === 0) this.inCall = 0;
  }

  check(method: string): "pass" | "drop" | string {
    const now = Date.now();
    if (now - this.windowStart >= 1_000) {
      this.windowStart = now;
      this.inWindow = 0;
      this.progressPassed = false;
    }
    this.inWindow++;
    if (this.inWindow > MAX_NOTIFICATIONS_PER_SECOND) {
      return `the server sent more than ${MAX_NOTIFICATIONS_PER_SECOND} notifications in one second`;
    }
    if (this.activeCalls > 0) {
      this.inCall++;
      if (this.inCall > MAX_NOTIFICATIONS_PER_CALL) {
        return `the server sent more than ${MAX_NOTIFICATIONS_PER_CALL} notifications for one call`;
      }
    }
    if (method === "notifications/progress" || method === "notifications/message") {
      if (this.inWindow > NOTIFICATIONS_PASSED_PER_SECOND) {
        if (method !== "notifications/progress" || this.progressPassed) return "drop";
        this.progressPassed = true;
        return "pass";
      }
      if (method === "notifications/progress") this.progressPassed = true;
    }
    return "pass";
  }
}

function findBoundaryIn(buf: Uint8Array, start: number): { end: number; skip: number } | null {
  for (let i = start; i < buf.length; i++) {
    const ch = buf[i];
    if (ch === 0x0a) {
      if (i + 1 < buf.length && buf[i + 1] === 0x0a) return { end: i, skip: 2 };
      if (i + 2 < buf.length && buf[i + 1] === 0x0d && buf[i + 2] === 0x0a) return { end: i, skip: 3 };
    } else if (ch === 0x0d) {
      if (i + 1 < buf.length && buf[i + 1] === 0x0d) return { end: i, skip: 2 };
      if (i + 3 < buf.length && buf[i + 1] === 0x0a && buf[i + 2] === 0x0d && buf[i + 3] === 0x0a) {
        return { end: i, skip: 4 };
      }
    }
  }
  return null;
}

const EMPTY_BYTES = new Uint8Array(0);
const NO_EVENTS: Array<{ raw: Uint8Array; framed: Uint8Array }> = [];

/** Incrementally splits SSE chunks on \n\n, \r\n\r\n, \r\r or \n\r\n in O(N) time. */
export class SseEventFramer {
  private buf = EMPTY_BYTES;
  private len = 0;

  get pendingBytes(): number {
    return this.len;
  }

  private append(data: Uint8Array, maxMessageBytes: number): void {
    const needed = this.len + data.byteLength;
    if (needed > this.buf.byteLength) {
      let next = this.buf.byteLength === 0 ? 256 : this.buf.byteLength * 2;
      if (next > maxMessageBytes) next = maxMessageBytes;
      if (next < needed) next = needed;
      const grown = new Uint8Array(next);
      if (this.len > 0) grown.set(this.buf.subarray(0, this.len), 0);
      this.buf = grown;
    }
    this.buf.set(data, this.len);
    this.len = needed;
  }

  private take(): Uint8Array {
    const out = this.len === this.buf.byteLength ? this.buf : this.buf.slice(0, this.len);
    this.buf = EMPTY_BYTES;
    this.len = 0;
    return out;
  }

  push(
    chunk: Uint8Array,
    maxMessageBytes: number,
  ): { ok: true; events: Array<{ raw: Uint8Array; framed: Uint8Array }> } | { ok: false; reason: string } {
    let events: Array<{ raw: Uint8Array; framed: Uint8Array }> | null = null;
    let offset = 0;

    if (this.len > 0 && chunk.byteLength > 0 && (chunk[0] === 0x0a || chunk[0] === 0x0d)) {
      const carryLen = Math.min(3, this.len);
      const headLen = Math.min(chunk.byteLength, 3);
      const bridge = new Uint8Array(carryLen + headLen);
      bridge.set(this.buf.subarray(this.len - carryLen, this.len), 0);
      bridge.set(chunk.subarray(0, headLen), carryLen);
      const cross = findBoundaryIn(bridge, 0);
      if (cross && cross.end < carryLen) {
        const consumedFromChunk = Math.max(0, cross.end + cross.skip - carryLen);
        const dropFromParts = carryLen - cross.end;
        if (this.len + consumedFromChunk > maxMessageBytes) {
          return { ok: false, reason: `the server sent a message larger than ${maxMessageBytes} bytes` };
        }
        if (consumedFromChunk > 0) this.append(chunk.subarray(0, consumedFromChunk), maxMessageBytes);
        const framed = this.take();
        const rawEnd = Math.max(0, framed.byteLength - (dropFromParts + consumedFromChunk));
        (events ??= []).push({ raw: framed.subarray(0, rawEnd), framed });
        offset = consumedFromChunk;
      }
    }

    while (offset < chunk.byteLength) {
      const bound = findBoundaryIn(chunk, offset);
      if (!bound) {
        const rest = offset === 0 ? chunk : chunk.subarray(offset);
        if (this.len + rest.byteLength > maxMessageBytes) {
          return { ok: false, reason: `the server sent a message larger than ${maxMessageBytes} bytes` };
        }
        this.append(rest, maxMessageBytes);
        break;
      }
      const rawEnd = bound.end;
      const frameEnd = bound.end + bound.skip;
      const slice = chunk.subarray(offset, frameEnd);
      if (this.len === 0) {
        if (slice.byteLength > maxMessageBytes) {
          return { ok: false, reason: `the server sent a message larger than ${maxMessageBytes} bytes` };
        }
        const copy = Uint8Array.from(slice);
        (events ??= []).push({ raw: copy.subarray(0, rawEnd - offset), framed: copy });
      } else {
        if (this.len + slice.byteLength > maxMessageBytes) {
          return { ok: false, reason: `the server sent a message larger than ${maxMessageBytes} bytes` };
        }
        this.append(slice, maxMessageBytes);
        const framed = this.take();
        (events ??= []).push({ raw: framed.subarray(0, framed.byteLength - bound.skip), framed });
      }
      offset = frameEnd;
    }

    return { ok: true, events: events ?? NO_EVENTS };
  }

  flush(): Uint8Array | null {
    if (this.len === 0) return null;
    return this.take();
  }
}

function extractSseData(eventBytes: Uint8Array): string | null {
  const text = Buffer.from(eventBytes.buffer, eventBytes.byteOffset, eventBytes.byteLength).toString("utf8");
  const dataLines: string[] = [];
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line.startsWith("data:")) {
      const rest = line.slice(5);
      dataLines.push(rest.startsWith(" ") ? rest.slice(1) : rest);
    } else if (line === "data") {
      dataLines.push("");
    }
  }
  if (dataLines.length === 0) return null;
  const joined = dataLines.join("\n");
  return joined.length > 0 ? joined : null;
}

function parseJsonRpcKind(data: string): { kind: "notification"; method: string } | { kind: "other" } | { kind: "bad" } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return { kind: "bad" };
  }
  if (!isPlainObject(parsed) || parsed["jsonrpc"] !== "2.0") return { kind: "bad" };
  if (typeof parsed["method"] === "string" && parsed["id"] === undefined) {
    return { kind: "notification", method: parsed["method"] };
  }
  return { kind: "other" };
}

export function cappedErrorResponse(response: Response, maxBytes = MAX_ERROR_BODY_BYTES): Response {
  const source = response.body;
  if (!source) return response;
  const reader = source.getReader();
  let total = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (total >= maxBytes) {
        controller.close();
        await reader.cancel().catch(() => {});
        return;
      }
      const { value, done } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        controller.enqueue(value.subarray(0, remaining));
        total = maxBytes;
        controller.close();
        await reader.cancel().catch(() => {});
        return;
      }
      total += value.byteLength;
      controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason).catch(() => {}),
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function wrapJsonResponse(response: Response, hooks: StreamHooks): Response {
  const reader = response.body!.getReader();
  const doneFetch = hooks.trackReader(reader);
  let total = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          doneFetch();
          controller.close();
          return;
        }
        total += value.byteLength;
        hooks.onBytes(value.byteLength);
        if (total > hooks.maxMessageBytes) {
          const msg = `the server sent a message larger than ${hooks.maxMessageBytes} bytes`;
          doneFetch();
          await reader.cancel().catch(() => {});
          hooks.onFatal(msg);
          controller.error(new Error(msg));
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        doneFetch();
        controller.error(hooks.cleanError(err));
      }
    },
    cancel: async (reason) => {
      doneFetch();
      await reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function wrapSseResponse(
  response: Response,
  hooks: StreamHooks,
  notifications: NotificationLimiter,
  onBadEvent: (bad: boolean) => boolean,
): Response {
  const reader = response.body!.getReader();
  const doneFetch = hooks.trackReader(reader);
  const framer = new SseEventFramer();
  const outQueue: Uint8Array[] = [];
  let outHead = 0;
  let queuedBytes = 0;

  const dequeue = (): Uint8Array | undefined => {
    if (outHead >= outQueue.length) return undefined;
    const next = outQueue[outHead]!;
    outQueue[outHead] = EMPTY_BYTES;
    outHead++;
    queuedBytes -= next.byteLength;
    if (outHead === outQueue.length) {
      outQueue.length = 0;
      outHead = 0;
    }
    return next;
  };

  const fail = async (controller: ReadableStreamDefaultController<Uint8Array>, msg: string) => {
    doneFetch();
    await reader.cancel().catch(() => {});
    hooks.onFatal(msg);
    controller.error(new Error(msg));
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const queued = dequeue();
      if (queued !== undefined) {
        controller.enqueue(queued);
        return;
      }
      while (!hooks.isClosed()) {
        let readRes: Awaited<ReturnType<typeof reader.read>>;
        try {
          readRes = await reader.read();
        } catch (err) {
          doneFetch();
          controller.error(hooks.cleanError(err));
          return;
        }
        if (readRes.done) {
          doneFetch();
          const tail = framer.flush();
          if (tail) controller.enqueue(tail);
          controller.close();
          return;
        }
        const chunk = readRes.value;
        hooks.onBytes(chunk.byteLength);
        if (framer.pendingBytes + chunk.byteLength > hooks.maxQueuedBytes) {
          await fail(controller, `the server sent too much output at once (more than ${hooks.maxQueuedBytes} bytes)`);
          return;
        }
        const res = framer.push(chunk, hooks.maxMessageBytes);
        if (!res.ok) {
          await fail(controller, res.reason);
          return;
        }
        for (const ev of res.events) {
          const data = extractSseData(ev.raw);
          if (data !== null) {
            const kind = parseJsonRpcKind(data);
            if (kind.kind === "bad") {
              if (onBadEvent(true)) {
                await fail(controller, `the server sent ${MAX_CONSECUTIVE_BAD_EVENTS} unreadable messages in a row`);
                return;
              }
              continue;
            }
            onBadEvent(false);
            if (kind.kind === "notification") {
              const verdict = notifications.check(kind.method);
              if (verdict === "drop") continue;
              if (verdict !== "pass") {
                await fail(controller, verdict);
                return;
              }
            }
          }
          if (queuedBytes + ev.framed.byteLength > hooks.maxQueuedBytes) {
            await fail(controller, `the server sent too much output at once (more than ${hooks.maxQueuedBytes} bytes)`);
            return;
          }
          outQueue.push(ev.framed);
          queuedBytes += ev.framed.byteLength;
        }
        const next = dequeue();
        if (next !== undefined) {
          controller.enqueue(next);
          return;
        }
      }
      doneFetch();
      controller.close();
    },
    cancel: async (reason) => {
      doneFetch();
      await reader.cancel(reason).catch(() => {});
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function isTooManyBadEvents(count: number): boolean {
  return count >= MAX_CONSECUTIVE_BAD_EVENTS;
}
