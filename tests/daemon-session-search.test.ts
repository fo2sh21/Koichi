import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { openLog } from "../src/core/event-log.ts";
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

async function setup() {
  const base = mkdtempSync(join(tmpdir(), "lma-search-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const provider = scripted([
    { finalAnswer: "zebra stripes answer", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    { finalAnswer: "sharedword second turn", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
  ]);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ stateDir, db, providerFactory: () => provider, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
  await client.reply();
  return { daemon, client, root };
}

function resultOf(msg: Record<string, unknown>): Record<string, unknown> {
  return msg["result"] as Record<string, unknown>;
}

function errorOf(msg: Record<string, unknown>): { code: number; message: string } {
  return msg["error"] as { code: number; message: string };
}

async function runTurn(client: Client, sessionId: string, id: number, text: string): Promise<string> {
  client.call("sessions.subscribe", { sessionId }, id * 100);
  await client.reply();
  client.call("prompt", { sessionId, text }, id);
  const started = await client.reply();
  const turnId = (resultOf(started)["turnId"] as string) ?? "";
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId || item["type"] !== "turn.ended") continue;
    return turnId;
  }
}

describe("daemon session search", () => {
  test("finds assistant text with session cursor and snippet", async () => {
    const { daemon, client, root } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, "tell me about zebras");
      client.call("sessions.search", { query: "zebra" }, 4);
      const res = resultOf(await client.reply());
      const hits = res["hits"] as { sessionId: string; cursor: number; snippet: string }[];
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0].sessionId).toBe(sessionId);
      expect(typeof hits[0].cursor).toBe("number");
      expect(hits[0].snippet.length).toBeGreaterThan(0);
      expect(hits[0].snippet).toContain("zebra");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("empty and unbalanced queries are invalid_params", async () => {
    const { daemon, client, root } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      await client.reply();
      client.call("sessions.search", { query: "   " }, 3);
      expect(errorOf(await client.reply()).code).toBe(-32602);
      client.call("sessions.search", { query: '"unbalanced' }, 4);
      expect(errorOf(await client.reply()).code).toBe(-32602);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("handover-carried lines are not duplicated", async () => {
    const { daemon, client, root } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, "first sharedword question");
      await runTurn(client, sessionId, 4, "second question");
      client.call("sessions.search", { query: "zebra" }, 5);
      const hits = (resultOf(await client.reply())["hits"] as { cursor: number }[]).map((h) => h.cursor);
      const unique = new Set(hits);
      expect(unique.size).toBe(hits.length);
      expect(hits.length).toBe(1);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
