import { connect, type Socket } from "node:net";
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
  const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; res: (m: Record<string, unknown>) => void }> = [];
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      const wi = waiters.findIndex((w) => w.pred(msg));
      if (wi >= 0) waiters.splice(wi, 1)[0].res(msg);
      else buf.push(msg);
    }
  });
  const nextMatching = (pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
    const i = buf.findIndex(pred);
    if (i >= 0) return Promise.resolve(buf.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for daemon message")), 15000);
      waiters.push({
        pred,
        res: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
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
  client.call(
    "initialize",
    {
      protocolVersion: { min: 1, max: 1 },
      client: { name: "test", version: "0", kind: "human" },
      capabilities: [],
    },
    1,
  );
  const hello = await client.reply();
  const version = (hello["result"] as { protocolVersion: number }).protocolVersion;
  if (version !== 1) throw new Error(`unexpected protocol version ${version}`);
}

export async function createSession(client: RpcClient, id: number, projectRoot: string, mode: string): Promise<string> {
  client.call("sessions.create", { projectRoot, mode }, id);
  const res = await client.reply();
  return (res["result"] as { session: { sessionId: string } }).session.sessionId;
}
