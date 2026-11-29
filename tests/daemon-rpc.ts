import { connect, type Socket } from "node:net";
import { parseCredential } from "../src/daemon/auth/credential.ts";
import { clientProofPayload, newNonce, sign } from "../src/daemon/auth/handshake.ts";
import { defaultKeyBackend } from "../src/daemon/auth/key-store.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";

export interface RpcClient {
  call(method: string, params: unknown, id: number): void;
  reply(): Promise<Record<string, unknown>>;
  notif(): Promise<{ method: string; params: Record<string, unknown> }>;
  close(): void;
}

export function dial(endpoint: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

export function attach(socket: Socket): RpcClient {
  const decoder = createLineDecoder();
  const buf: Record<string, unknown>[] = [];
  const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; res: (m: Record<string, unknown>) => void; rej: (e: Error) => void }> = [];
  const closedError = (): Error => new Error("connection closed while waiting for daemon message");
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      const wi = waiters.findIndex((w) => w.pred(msg));
      if (wi >= 0) {
        const [w] = waiters.splice(wi, 1);
        w.res(msg);
      } else buf.push(msg);
    }
  });
  let ended = false;
  const failWaiters = (): void => {
    ended = true;
    const err = closedError();
    for (const w of waiters.splice(0)) w.rej(err);
  };
  socket.on("end", failWaiters);
  socket.on("error", failWaiters);
  socket.on("close", failWaiters);
  const nextMatching = (pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
    const i = buf.findIndex(pred);
    if (i >= 0) return Promise.resolve(buf.splice(i, 1)[0]);
    if (ended || socket.destroyed) return Promise.reject(closedError());
    return new Promise((resolve, reject) => {
      const entry = {
        pred,
        res: (m: Record<string, unknown>) => {
          clearTimeout(timer);
          resolve(m);
        },
        rej: (e: Error) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      const timer = setTimeout(() => {
        const wi = waiters.indexOf(entry);
        if (wi >= 0) waiters.splice(wi, 1);
        reject(new Error("timed out waiting for daemon message"));
      }, 15000);
      waiters.push(entry);
    });
  };
  return {
    call(method, params, id): void {
      socket.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    },
    reply(): Promise<Record<string, unknown>> {
      return nextMatching((m) => "id" in m);
    },
    async notif(): Promise<{ method: string; params: Record<string, unknown> }> {
      const m = await nextMatching((m2) => !("id" in m2) && typeof m2["method"] === "string");
      return { method: m["method"] as string, params: m["params"] as Record<string, unknown> };
    },
    close(): void {
      socket.destroy();
    },
  };
}

export async function initialize(client: RpcClient): Promise<void> {
  const nonce = newNonce();
  client.call(
    "initialize",
    {
      protocolVersion: { min: 1, max: 1 },
      client: { name: "test", version: "0", kind: "human" },
      capabilities: [],
      nonce,
    },
    1,
  );
  const hello = await client.reply();
  const result = hello["result"] as { protocolVersion: number; challenge?: string; host?: { daemonId: string } };
  if (result.protocolVersion !== 1) throw new Error(`unexpected protocol version ${result.protocolVersion}`);
  if (!result.host || result.challenge === undefined) return;
  const raw = await (await defaultKeyBackend()).get(`client-${result.host.daemonId}`);
  if (raw === null) throw new Error("no local credential for test daemon");
  const cred = parseCredential(raw);
  const signature = sign(
    cred.privateKey,
    clientProofPayload({ challenge: result.challenge, clientNonce: nonce, hostFingerprint: cred.hostFingerprint, clientId: cred.clientId }),
  );
  client.call("authenticate", { clientId: cred.clientId, signature }, 1);
  const authed = await client.reply();
  if (!("result" in authed)) throw new Error(`authenticate failed: ${JSON.stringify(authed["error"])}`);
}

export async function createSession(client: RpcClient, id: number, projectRoot: string, mode: string): Promise<string> {
  client.call("sessions.create", { projectRoot, mode }, id);
  const res = await client.reply();
  return (res["result"] as { session: { sessionId: string } }).session.sessionId;
}
