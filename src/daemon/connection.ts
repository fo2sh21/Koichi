import { randomBytes } from "node:crypto";
import { scrubSecrets } from "../core/event-log.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { createLineDecoder, encodeMessage } from "../protocol/framing.ts";
import { validateRequest } from "../protocol/registry.ts";
import { PROTOCOL_VERSION, negotiate } from "../protocol/version.ts";
import type { Channel } from "./transport.ts";

export type { Channel } from "./transport.ts";

export const METHOD_NOT_FOUND = "method_not_found";

export interface ConnectionContext {
  readonly connectionId: string;
  readonly closed: boolean;
  bufferedBytes(): number;
  sendNotification(method: string, params: unknown): void;
  close(): void;
}

export interface ConnectionHandlers {
  daemonVersion: string;
  capabilities: string[];
  onRequest(method: string, params: unknown, ctx: ConnectionContext): Promise<unknown> | unknown;
  onClose?(): void;
}

export interface Connection {
  readonly connectionId: string;
  readonly initialized: boolean;
  close(): void;
}

function errorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const scrubbed = scrubSecrets(raw);
  return typeof scrubbed === "string" ? scrubbed : "internal error";
}

export function createConnection(channel: Channel, handlers: ConnectionHandlers): Connection {
  const connectionId = randomBytes(16).toString("hex");
  const decoder = createLineDecoder();
  let initialized = false;
  let closed = false;

  const ctx: ConnectionContext = {
    connectionId,
    get closed(): boolean {
      return closed;
    },
    bufferedBytes(): number {
      try {
        return channel.bufferedBytes();
      } catch {
        return 0;
      }
    },
    sendNotification(method: string, params: unknown): void {
      if (closed) return;
      channel.send(encodeMessage({ jsonrpc: "2.0", method, params }));
    },
    close(): void {
      void conn.close();
    },
  };

  function send(id: unknown, payload: Record<string, unknown>): void {
    if (closed) return;
    channel.send(encodeMessage({ jsonrpc: "2.0", id, ...payload }));
  }

  function failFast(id: unknown, code: number, message: string): void {
    send(id, { error: { code, message } });
    void conn.close();
  }

  function handleMessage(msg: unknown): void {
    if (typeof msg !== "object" || msg === null) {
      send(null, { error: { code: ERROR_CODES.invalid_request, message: "message must be an object" } });
      return;
    }
    const rec = msg as Record<string, unknown>;
    if (typeof rec["method"] === "string") {
      void handleCall(rec["method"], rec["params"], rec["id"]);
      return;
    }
    if ("result" in rec || "error" in rec) return;
    send(null, { error: { code: ERROR_CODES.invalid_request, message: "message is not a request or response" } });
  }

  function validId(id: unknown): id is string | number | null {
    return typeof id === "string" || typeof id === "number" || id === null;
  }

  async function handleCall(method: string, params: unknown, id: unknown): Promise<void> {
    if (id === undefined) return;
    if (!validId(id)) {
      send(null, { error: { code: ERROR_CODES.invalid_request, message: "request id must be a string, number, or null" } });
      return;
    }
    if (method === "initialize") {
      if (initialized) {
        send(id, { error: { code: ERROR_CODES.invalid_state, message: "connection is already initialized" } });
        return;
      }
      const checked = validateRequest("initialize", params);
      if (!checked.ok) {
        send(id, { error: { code: checked.code, message: checked.message } });
        return;
      }
      const range = (checked.params as { protocolVersion: { min: number; max: number } }).protocolVersion;
      const negotiated = negotiate(range);
      if (!negotiated.ok) {
        failFast(id, ERROR_CODES.version_mismatch, `protocol version mismatch: client range [${range.min}, ${range.max}] does not include ${PROTOCOL_VERSION}`);
        return;
      }
      initialized = true;
      send(id, {
        result: {
          protocolVersion: negotiated.version,
          daemon: { version: handlers.daemonVersion },
          capabilities: handlers.capabilities,
          challenge: randomBytes(32).toString("base64url"),
        },
      });
      return;
    }
    if (!initialized) {
      send(id, { error: { code: ERROR_CODES.invalid_state, message: "connection must call initialize first" } });
      return;
    }
    const checked = validateRequest(method, params);
    if (!checked.ok) {
      send(id, { error: { code: checked.code, message: checked.message } });
      return;
    }
    try {
      const result = await handlers.onRequest(method, checked.params, ctx);
      send(id, { result });
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === METHOD_NOT_FOUND) {
        send(id, { error: { code: ERROR_CODES.method_not_found, message: `method not implemented: ${method}` } });
        return;
      }
      if (typeof code === "number" && Number.isInteger(code)) {
        const message = e instanceof Error ? e.message : String(e);
        send(id, { error: { code, message: message.slice(0, 4096) || "request failed" } });
        return;
      }
      send(id, { error: { code: ERROR_CODES.internal_error, message: errorMessage(e) } });
    }
  }

  channel.onData((chunk) => {
    if (closed) return;
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) {
        if (decoded.error.code === "line_too_long") {
          failFast(null, ERROR_CODES.invalid_request, "line exceeds maxLineBytes");
        } else if (decoded.error.code === "invalid_json") {
          send(null, { error: { code: ERROR_CODES.parse_error, message: "line is not valid JSON" } });
        } else {
          send(null, { error: { code: ERROR_CODES.invalid_request, message: "line is not a JSON-RPC 2.0 message object" } });
        }
        continue;
      }
      handleMessage(decoded.message);
    }
  });
  channel.onClose(() => {
    closed = true;
    handlers.onClose?.();
  });

  const conn: Connection = {
    connectionId,
    get initialized(): boolean {
      return initialized;
    },
    close(): void {
      if (closed) return;
      closed = true;
      channel.close();
    },
  };
  return conn;
}
