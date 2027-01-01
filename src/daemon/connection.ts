import { randomBytes } from "node:crypto";
import { scrubSecrets } from "../core/event-log.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { createLineDecoder, encodeMessage, extractOversizeId } from "../protocol/framing.ts";
import { REGISTRY, validateRequest } from "../protocol/registry.ts";
import { PROTOCOL_VERSION, negotiate } from "../protocol/version.ts";
import type { Scope } from "../protocol/common.ts";
import { clientProofPayload, hostProofPayload, sign, verify } from "./auth/handshake.ts";
import { requiredScope } from "./auth/scopes.ts";
import type { Channel } from "./transport.ts";

export type { Channel } from "./transport.ts";

export const METHOD_NOT_FOUND = "method_not_found";

export interface ConnectionContext {
  readonly connectionId: string;
  readonly closed: boolean;
  readonly client: AuthedClient | null;
  readonly channel: ConnectionChannel;
  bufferedBytes(): number;
  sendNotification(method: string, params: unknown): void;
  close(): void;
}

export type ConnectionChannel = "pipe" | "stdio";

export interface AuthedClient {
  clientId: string;
  name: string;
  kind: "human" | "agent";
  scopes: Scope[];
  projects: string[];
  actsAsUser?: true;
  maxRuns?: number;
}

export type AuthFailureReason = "unknown_client" | "bad_signature";

export interface ConnectionAuth {
  host: {
    daemonId: string;
    publicKey: string;
    privateKey: string;
    fingerprint: string;
  };
  lookup(clientId: string): (AuthedClient & { publicKey: string }) | null;
  unauthTimeoutMs?: number;
  onAuthFailed?(clientId: string, reason: AuthFailureReason): void;
  onAuthenticated?(client: AuthedClient, ctx: ConnectionContext): void;
}

export interface ConnectionHandlers {
  daemonVersion: string;
  capabilities: string[];
  auth?: ConnectionAuth;
  channel?: ConnectionChannel;
  onRequest(method: string, params: unknown, ctx: ConnectionContext): Promise<unknown> | unknown;
  onClose?(): void;
}

export interface Connection {
  readonly connectionId: string;
  readonly initialized: boolean;
  readonly client: AuthedClient | null;
  close(): void;
}

function errorMessage(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const scrubbed = scrubSecrets(raw);
  return typeof scrubbed === "string" ? scrubbed : "internal error";
}

export function createConnection(channel: Channel, handlers: ConnectionHandlers): Connection {
  const connectionId = randomBytes(16).toString("hex");
  const oversizeIds: Array<string | number | null | undefined> = [];
  const decoder = createLineDecoder({
    onOversizeLine: (head) => {
      oversizeIds.push(extractOversizeId(head));
    },
  });
  let initialized = false;
  let closed = false;
  const auth = handlers.auth ?? null;
  let authed: AuthedClient | null = null;
  let challenge: string | null = null;
  let clientNonce: string | null = null;
  let authenticateCalled = false;
  let unauthTimer: ReturnType<typeof setTimeout> | null = null;

  const ctx: ConnectionContext = {
    connectionId,
    get closed(): boolean {
      return closed;
    },
    get client(): AuthedClient | null {
      return authed;
    },
    channel: handlers.channel ?? "pipe",
    bufferedBytes(): number {
      try {
        return channel.bufferedBytes();
      } catch {
        return 0;
      }
    },
    sendNotification(method: string, params: unknown): void {
      if (closed) return;
      if (auth && authed === null) return;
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

  function clearUnauthTimer(): void {
    if (unauthTimer !== null) {
      clearTimeout(unauthTimer);
      unauthTimer = null;
    }
  }

  if (auth) {
    unauthTimer = setTimeout(() => {
      unauthTimer = null;
      conn.close();
    }, auth.unauthTimeoutMs ?? 5000);
    if (typeof (unauthTimer as unknown as { unref?: unknown }).unref === "function") {
      (unauthTimer as unknown as { unref(): void }).unref();
    }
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
      if (auth) {
        const nonce = (checked.params as { nonce?: unknown }).nonce;
        if (typeof nonce !== "string") {
          failFast(id, ERROR_CODES.unauthorized, "initialize requires a client nonce");
          return;
        }
        const range = (checked.params as { protocolVersion: { min: number; max: number } }).protocolVersion;
        const negotiated = negotiate(range);
        if (!negotiated.ok) {
          failFast(id, ERROR_CODES.version_mismatch, `protocol version mismatch: client range [${range.min}, ${range.max}] does not include ${PROTOCOL_VERSION}`);
          return;
        }
        challenge = randomBytes(32).toString("base64url");
        clientNonce = nonce;
        initialized = true;
        send(id, {
          result: {
            protocolVersion: negotiated.version,
            daemon: { version: handlers.daemonVersion },
            capabilities: handlers.capabilities,
            challenge,
            host: {
              daemonId: auth.host.daemonId,
              publicKey: auth.host.publicKey,
              signature: sign(auth.host.privateKey, hostProofPayload({ challenge, clientNonce: nonce })),
            },
          },
        });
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
    if (auth && method === "authenticate") {
      if (!initialized || challenge === null || clientNonce === null) {
        send(id, { error: { code: ERROR_CODES.invalid_state, message: "connection must call initialize first" } });
        return;
      }
      if (authenticateCalled) {
        send(id, { error: { code: ERROR_CODES.invalid_state, message: "connection has already authenticated" } });
        return;
      }
      authenticateCalled = true;
      const checked = validateRequest("authenticate", params);
      if (!checked.ok) {
        send(id, { error: { code: checked.code, message: checked.message } });
        return;
      }
      const { clientId, signature } = checked.params as { clientId: string; signature: string };
      const record = auth.lookup(clientId);
      const ok =
        record !== null &&
        verify(
          record.publicKey,
          clientProofPayload({ challenge, clientNonce, hostFingerprint: auth.host.fingerprint, clientId }),
          signature,
        );
      if (!ok) {
        failFast(id, ERROR_CODES.unauthorized, "authentication failed");
        try {
          auth.onAuthFailed?.(clientId, record === null ? "unknown_client" : "bad_signature");
        } catch {}
        return;
      }
      authed = {
        clientId: record.clientId,
        name: record.name,
        kind: record.kind,
        scopes: [...record.scopes],
        projects: [...record.projects],
        ...(record.actsAsUser === true ? { actsAsUser: true as const } : {}),
        ...(record.maxRuns !== undefined ? { maxRuns: record.maxRuns } : {}),
      };
      clearUnauthTimer();
      send(id, { result: { clientId: authed.clientId, scopes: authed.scopes, projects: authed.projects } });
      auth.onAuthenticated?.(authed, ctx);
      return;
    }
    if (auth && authed === null) {
      send(id, { error: { code: ERROR_CODES.unauthorized, message: "connection is not authenticated" } });
      return;
    }
    if (auth && authed !== null) {
      const need = requiredScope(method);
      if (need !== null && Object.hasOwn(REGISTRY, method) && (need === undefined || !authed.scopes.includes(need))) {
        send(id, {
          error: {
            code: ERROR_CODES.forbidden_scope,
            message:
              need === undefined
                ? `method ${method} is not mapped to a scope`
                : `method ${method} requires scope "${need}"`,
          },
        });
        return;
      }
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
        const data = (e as { data?: unknown } | null)?.data;
        send(id, { error: { code, message: message.slice(0, 4096) || "request failed", ...(data !== undefined ? { data } : {}) } });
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
          const id = oversizeIds.length > 0 ? oversizeIds.shift() : undefined;
          failFast(id ?? null, ERROR_CODES.invalid_request, "line exceeds maxLineBytes");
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
    get client(): AuthedClient | null {
      return authed;
    },
    close(): void {
      if (closed) return;
      closed = true;
      clearUnauthTimer();
      channel.close();
    },
  };
  return conn;
}
