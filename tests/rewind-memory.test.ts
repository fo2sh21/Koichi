import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "./scripted-provider.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function dial(endpoint: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

interface Client {
  call(method: string, params: unknown, id: number): void;
  reply(): Promise<Record<string, unknown>>;
  notif(): Promise<{ method: string; params: Record<string, unknown> }>;
  close(): void;
}

function attach(socket: Socket): Client {
  const decoder = createLineDecoder();
  const buf: Record<string, unknown>[] = [];
  const waiters: Array<(m: Record<string, unknown>) => boolean> = [];
  const resolvers: Array<(m: Record<string, unknown>) => void> = [];
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      const wi = waiters.findIndex((p) => p(msg));
      if (wi >= 0) {
        waiters.splice(wi, 1);
        resolvers.splice(wi, 1)[0](msg);
      } else buf.push(msg);
    }
  });
  function nextMatching(pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const i = buf.findIndex(pred);
    if (i >= 0) return Promise.resolve(buf.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for daemon message")), 15000);
      waiters.push(pred);
      resolvers.push((m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
  }
  return {
    call(method, params, id): void {
      socket.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    },
    reply(): Promise<Record<string, unknown>> {
      return nextMatching((m) => "id" in m);
    },
    async notif(): Promise<{ method: string; params: Record<string, unknown> }> {
      const m = await nextMatching((m2) => !("id" in m2));
      return { method: m["method"] as string, params: m["params"] as Record<string, unknown> };
    },
    close(): void {
      socket.destroy();
    },
  };
}

function resultOf(msg: Record<string, unknown>): Record<string, unknown> {
  return msg["result"] as Record<string, unknown>;
}

async function runTurn(client: Client, sessionId: string, id: number, text: string): Promise<string> {
  client.call("prompt", { sessionId, text }, id);
  const started = await client.reply();
  const turnId = resultOf(started)["turnId"] as string;
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId || item["type"] !== "turn.ended") continue;
    return turnId;
  }
}

async function runSlash(client: Client, sessionId: string, id: number, text: string): Promise<string> {
  client.call("prompt", { sessionId, text }, id);
  const res = resultOf(await client.reply());
  expect(res["disposition"]).toBe("handled");
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["type"] !== "command.output") continue;
    return (item["text"] as string) ?? "";
  }
}

const answer = (text: string) => ({ finalAnswer: text, stopReason: "completed", tokensIn: 1, tokensOut: 1 });

describe("rewind memory", () => {
  test("the next turn after a rewind carries a cumulative note of abandoned attempts, logged as an event", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-rwmem-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const provider = scripted([answer("alpha"), answer("beta"), answer("gamma"), answer("delta")] as Parameters<typeof scripted>[0]);
    const rawDb = openLog(":memory:");
    const db = rawDb as unknown as Database;
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db: rawDb, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    try {
      client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
      await client.reply();
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = ((await client.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      const turn1 = await runTurn(client, sessionId, 11, "set things up");
      const ckpt = createCheckpoint(db, turn1, { registry: defaultRegistry(), projectRoot: root, stateDir, label: "t1-end" });
      await runTurn(client, sessionId, 12, "attempt-one-marker");
      await runSlash(client, sessionId, 13, `/rewind ${ckpt.checkpointId} conversation`);
      await runTurn(client, sessionId, 14, "attempt-two-marker");
      const firstBody = JSON.stringify(provider.requests[provider.requests.length - 1]?.body ?? {});
      expect(firstBody).toContain("attempt-one-marker");
      expect(firstBody).toContain("Earlier attempts from here were abandoned");
      expect(firstBody).not.toContain("beta");
      await runSlash(client, sessionId, 15, `/rewind ${ckpt.checkpointId} conversation`);
      await runTurn(client, sessionId, 16, "attempt-three");
      const secondBody = JSON.stringify(provider.requests[provider.requests.length - 1]?.body ?? {});
      expect(secondBody).toContain("attempt-one-marker");
      expect(secondBody).toContain("attempt-two-marker");
      const logged = readRun(db, sessionId).filter((e) => e.kind === "session.rewind_memory");
      expect(logged.map((e) => (JSON.parse(e.payload) as { attempts: number }).attempts)).toEqual([1, 2]);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
