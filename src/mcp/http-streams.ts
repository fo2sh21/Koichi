import { isPlainObject } from "./listing.ts";

export const DEFAULT_MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_QUEUED_BYTES = 32 * 1024 * 1024;
export const MAX_ERROR_BODY_BYTES = 64 * 1024;
const NOTIFICATIONS_PASSED_PER_SECOND = 200;
const MAX_NOTIFICATIONS_PER_SECOND = 10_000;
const MAX_NOTIFICATIONS_PER_CALL = 100_000;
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
  private trackingCall = false;

  beginCall(): void {
    this.trackingCall = true;
    this.inCall = 0;
  }

  endCall(): void {
    this.trackingCall = false;
    this.inCall = 0;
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
    if (this.trackingCall) {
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

function findEventBoundary(buf: Uint8Array): { end: number; skip: number } | null {
  for (let i = 0; i < buf.length; i++) {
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
  return dataLines.length > 0 ? dataLines.join("\n") : null;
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

function concatBytes(parts: Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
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
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  const outQueue: Uint8Array[] = [];
  let queuedBytes = 0;

  const fail = async (controller: ReadableStreamDefaultController<Uint8Array>, msg: string) => {
    doneFetch();
    await reader.cancel().catch(() => {});
    hooks.onFatal(msg);
    controller.error(new Error(msg));
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (outQueue.length > 0) {
        const next = outQueue.shift()!;
        queuedBytes -= next.byteLength;
        controller.enqueue(next);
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
          if (pendingBytes > 0) controller.enqueue(concatBytes(pending, pendingBytes));
          pending = [];
          pendingBytes = 0;
          controller.close();
          return;
        }
        const chunk = readRes.value;
        hooks.onBytes(chunk.byteLength);
        if (pendingBytes + chunk.byteLength > hooks.maxQueuedBytes) {
          await fail(controller, `the server sent too much output at once (more than ${hooks.maxQueuedBytes} bytes)`);
          return;
        }
        pending.push(chunk);
        pendingBytes += chunk.byteLength;
        let combined = concatBytes(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;

        while (combined.byteLength > 0) {
          const bound = findEventBoundary(combined);
          if (!bound) {
            if (combined.byteLength > hooks.maxMessageBytes) {
              await fail(controller, `the server sent a message larger than ${hooks.maxMessageBytes} bytes`);
              return;
            }
            pending.push(combined);
            pendingBytes = combined.byteLength;
            break;
          }
          const rawEvent = combined.subarray(0, bound.end);
          const framed = combined.subarray(0, bound.end + bound.skip);
          combined = combined.subarray(bound.end + bound.skip);
          if (framed.byteLength > hooks.maxMessageBytes) {
            await fail(controller, `the server sent a message larger than ${hooks.maxMessageBytes} bytes`);
            return;
          }
          const data = extractSseData(rawEvent);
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
          if (queuedBytes + framed.byteLength > hooks.maxQueuedBytes) {
            await fail(controller, `the server sent too much output at once (more than ${hooks.maxQueuedBytes} bytes)`);
            return;
          }
          outQueue.push(Uint8Array.from(framed));
          queuedBytes += framed.byteLength;
        }

        if (outQueue.length > 0) {
          const next = outQueue.shift()!;
          queuedBytes -= next.byteLength;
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
