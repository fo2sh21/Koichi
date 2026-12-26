import { ERROR_CODES } from "../protocol/errors.ts";
import { createLineDecoder, encodeMessage } from "../protocol/framing.ts";
import { PROTOCOL_VERSION } from "../protocol/version.ts";
import type { Credential } from "../daemon/auth/credential.ts";
import {
  clientProofPayload,
  fingerprint,
  hostProofPayload,
  newNonce,
  sign,
  verify,
} from "../daemon/auth/handshake.ts";
import { ClientRpcError, type ClientAuth, type ClientInfo, type ConnectOptions, type DaemonClient, type Notification } from "./types.ts";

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

export async function handshake(
  transport: Transport,
  info: ClientInfo,
  opts?: ConnectOptions,
): Promise<DaemonClient> {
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
      if (!decoded.ok) {
        if (decoded.error.code === "line_too_long") {
          failPending(new ClientRpcError(ERROR_CODES.internal, "daemon sent a line too large for this client to accept"));
          markClosed();
          try {
            transport.destroy();
          } catch {}
          return;
        }
        continue;
      }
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
  const nonce = newNonce();
  try {
    hello = await sendRequest<Record<string, unknown>>("initialize", {
      protocolVersion: { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION },
      client: { name: info.name, version: info.version, kind: info.kind },
      capabilities: [],
      nonce,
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

  let auth: ClientAuth | null = null;
  try {
    auth = await authenticate(hello, nonce, opts?.credential);
  } catch (e) {
    await close();
    throw e;
  }

  async function authenticate(
    helloMsg: Record<string, unknown>,
    clientNonce: string,
    source: ConnectOptions["credential"],
  ): Promise<ClientAuth | null> {
    const credential: Credential | null =
      typeof source === "function" ? await source() : (source ?? null);
    const challenge = helloMsg["challenge"];
    const host = helloMsg["host"] as { daemonId?: unknown; publicKey?: unknown; signature?: unknown } | undefined;
    if (credential === null) {
      if (host === undefined && opts?.allowUnidentifiedDaemon !== true) {
        throw new ClientRpcError(ERROR_CODES.unauthorized, "daemon offered no host identity");
      }
      return null;
    }
    if (
      typeof challenge !== "string" ||
      !host ||
      typeof host.daemonId !== "string" ||
      typeof host.publicKey !== "string" ||
      typeof host.signature !== "string"
    ) {
      throw new ClientRpcError(ERROR_CODES.unauthorized, "daemon host identity is missing or invalid");
    }
    if (host.daemonId !== credential.daemonId || fingerprint(host.publicKey) !== credential.hostFingerprint) {
      throw new ClientRpcError(ERROR_CODES.unauthorized, "daemon host identity does not match the pinned credential");
    }
    if (!verify(host.publicKey, hostProofPayload({ challenge, clientNonce }), host.signature)) {
      throw new ClientRpcError(ERROR_CODES.unauthorized, "daemon host signature check failed");
    }
    const signature = sign(
      credential.privateKey,
      clientProofPayload({
        challenge,
        clientNonce,
        hostFingerprint: credential.hostFingerprint,
        clientId: credential.clientId,
      }),
    );
    const result = await sendRequest<{ clientId?: unknown; scopes?: unknown; projects?: unknown }>("authenticate", {
      clientId: credential.clientId,
      signature,
    });
    if (
      typeof result.clientId !== "string" ||
      !Array.isArray(result.scopes) ||
      !Array.isArray(result.projects)
    ) {
      throw new ClientRpcError(ERROR_CODES.unauthorized, "daemon returned an invalid authentication result");
    }
    return {
      clientId: result.clientId,
      scopes: result.scopes as ClientAuth["scopes"],
      projects: result.projects as ClientAuth["projects"],
    };
  }

  return {
    hello,
    auth,
    request: sendRequest,
    notifications,
    closed,
    close,
  };
}
