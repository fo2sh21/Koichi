import { ERROR_CODES } from "../protocol/errors.ts";
import { createLineDecoder, encodeMessage } from "../protocol/framing.ts";
import { PROTOCOL_VERSION } from "../protocol/version.ts";
import { ClientRpcError, type ClientInfo, type DaemonClient, type Notification } from "./types.ts";

export interface Transport {
  send(line: string): void;
  onData(cb: (chunk: Buffer) => void): void;
  onClose(cb: () => void): void;
  destroy(): void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

export async function handshake(transport: Transport, info: ClientInfo): Promise<DaemonClient> {
  const decoder = createLineDecoder();
  const pending = new Map<number, Pending>();
  const queue: Notification[] = [];
  let nextId = 0;
  let isClosed = false;
  let notifStarted = false;
  let wake: (() => void) | null = null;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  function signal(): void {
    if (wake !== null) {
      const w = wake;
      wake = null;
      w();
    }
  }

  function failPending(err: ClientRpcError): void {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  }

  function markClosed(): void {
    if (isClosed) return;
    isClosed = true;
    failPending(new ClientRpcError(ERROR_CODES.internal, "connection closed"));
    signal();
    resolveClosed();
  }

  transport.onData((chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      if ("id" in msg) {
        const id = msg["id"];
        if (typeof id !== "number" || !pending.has(id)) continue;
        const p = pending.get(id) as Pending;
        pending.delete(id);
        const err = msg["error"] as Record<string, unknown> | undefined;
        if (err !== undefined) {
          const code = typeof err["code"] === "number" ? err["code"] : ERROR_CODES.internal;
          const message = typeof err["message"] === "string" ? err["message"] : "request failed";
          p.reject(new ClientRpcError(code, message, err["data"]));
        } else {
          p.resolve(msg["result"]);
        }
        continue;
      }
      if (typeof msg["method"] === "string") {
        const params = msg["params"] as Record<string, unknown> | undefined;
        queue.push({ method: msg["method"] as string, params: params ?? {} });
        signal();
      }
    }
  });
  transport.onClose(() => markClosed());

  function sendRequest<T>(method: string, params: unknown): Promise<T> {
    if (isClosed) return Promise.reject(new ClientRpcError(ERROR_CODES.internal, "connection is closed"));
    const id = ++nextId;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      try {
        transport.send(encodeMessage({ jsonrpc: "2.0", id, method, params }));
      } catch (e) {
        pending.delete(id);
        reject(e);
      }
    });
  }

  async function close(): Promise<void> {
    markClosed();
    try {
      transport.destroy();
    } catch {}
    await closed;
  }

  function notifications(): AsyncIterable<Notification> {
    if (notifStarted) throw new Error("notifications() may only be called once");
    notifStarted = true;
    return (async function* (): AsyncIterable<Notification> {
      for (;;) {
        while (queue.length > 0) yield queue.shift() as Notification;
        if (isClosed) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
          if (isClosed || queue.length > 0) {
            wake = null;
            resolve();
          }
        });
      }
    })();
  }

  let hello: Record<string, unknown>;
  try {
    hello = await sendRequest<Record<string, unknown>>("initialize", {
      protocolVersion: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION },
      client: { name: info.name, version: info.version, kind: info.kind },
      capabilities: [],
    });
  } catch (e) {
    await close();
    throw e;
  }
  if (typeof hello["protocolVersion"] !== "number" || hello["protocolVersion"] !== PROTOCOL_VERSION) {
    const err = new ClientRpcError(ERROR_CODES.version_mismatch, "daemon negotiated an unsupported protocol version");
    await close();
    throw err;
  }

  return {
    hello,
    request: sendRequest,
    notifications,
    closed,
    close,
  };
}
