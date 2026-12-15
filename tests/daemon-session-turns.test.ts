import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { openLog } from "../src/core/event-log.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "./scripted-provider.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";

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
  msg(): Promise<Record<string, unknown>>;
  reply(): Promise<Record<string, unknown>>;
  notif(): Promise<{ method: string; params: Record<string, unknown> }>;
  close(): void;
}

function attach(socket: Socket): Client {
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
  const isReply = (m: Record<string, unknown>) => "id" in m;
  const isNotif = (m: Record<string, unknown>) => !("id" in m) && typeof m["method"] === "string";
  const msg = (): Promise<Record<string, unknown>> => nextMatching(() => true);
  return {
    call(method, params, id): void {
      socket.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    },
    msg,
    reply(): Promise<Record<string, unknown>> {
      return nextMatching(isReply);
    },
    async notif(): Promise<{ method: string; params: Record<string, unknown> }> {
      const m = await nextMatching(isNotif);
      return { method: m["method"] as string, params: m["params"] as Record<string, unknown> };
    },
    close(): void {
      socket.destroy();
    },
  };
}

function hangingProvider(): Provider {
  return {
    id: "hang",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(): AsyncIterable<StreamEvent> {
      await new Promise<never>(() => {});
      yield { type: "finish", reason: "stop" };
    },
  };
}

async function setup(factory: () => Provider) {
  const base = mkdtempSync(join(tmpdir(), "lma-sess-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
  const hello = await client.reply();
  expect((hello["result"] as { protocolVersion: number }).protocolVersion).toBe(1);
  return { daemon, client, root, stateDir, db };
}

async function createSession(client: Client, id: number, root: string, mode: string): Promise<string> {
  client.call("sessions.create", { projectRoot: root, mode }, id);
  const res = await client.reply();
  return (res["result"] as { session: { sessionId: string } }).session.sessionId;
}

async function collectTurn(client: Client, turnId: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  for (;;) {
    const n = await client.notif();
    if (n.method === "delta") continue;
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    items.push(item);
    if (item["type"] === "turn.ended") return items;
  }
}

describe("daemon session turns", () => {
  test("create, subscribe, prompt streams deltas before the durable item and ends succeeded", async () => {
    const provider = scripted([{ finalAnswer: "hello there", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      expect(((await client.reply())["result"] as { cursor: number }).cursor).toBe(2);
      client.call("prompt", { sessionId, text: "say hi" }, 4);
      const started = await client.reply();
      expect((started["result"] as { disposition: string }).disposition).toBe("started");
      const turnId = (started["result"] as { turnId: string }).turnId;

      const seen: string[] = [];
      let deltaIdx = -1;
      let itemIdx = -1;
      for (;;) {
        const n = await client.notif();
        if (n.method === "delta") {
          const p = n.params;
          if (p["turnId"] === turnId && typeof p["chunk"] === "string" && (p["chunk"] as string).includes("hello")) {
            if (deltaIdx < 0) deltaIdx = seen.length;
          }
          seen.push("delta");
          continue;
        }
        if (n.method !== "event") continue;
        const item = n.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== turnId) continue;
        seen.push(String(item["type"]));
        if (item["type"] === "assistant_message" && itemIdx < 0) itemIdx = seen.length - 1;
        if (item["type"] === "turn.ended") {
          expect(item["status"]).toBe("succeeded");
          break;
        }
      }
      expect(deltaIdx).toBeGreaterThanOrEqual(0);
      expect(itemIdx).toBeGreaterThanOrEqual(0);
      expect(deltaIdx).toBeLessThan(itemIdx);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("prompt while a turn runs is invalid_state; interrupt ends it interrupted", async () => {
    const { daemon, client, root } = await setup(() => hangingProvider());
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "hang" }, 4);
      const started = await client.reply();
      const turnId = (started["result"] as { turnId: string }).turnId;
      client.call("prompt", { sessionId, text: "again" }, 5);
      const busy = await client.reply();
      expect((busy["error"] as { code: number }).code).toBe(-32005);
      client.call("turn.interrupt", { sessionId }, 6);
      expect(((await client.reply())["result"] as { sessionId: string }).sessionId).toBe(sessionId);
      const items = await collectTurn(client, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "interrupted" });
      client.call("turn.interrupt", { sessionId }, 7);
      expect(((await client.reply())["error"] as { code: number }).code).toBe(-32005);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("steer queues into the next turn and btw is prepended once", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? { finalAnswer: "first-done", stopReason: "completed", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "second-done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("turn.btw", { sessionId, text: "rememberNB" }, 4);
      expect(((await client.reply())["result"] as { sessionId: string }).sessionId).toBe(sessionId);
      client.call("prompt", { sessionId, text: "firstQ" }, 5);
      const firstId = ((await client.reply())["result"] as { turnId: string }).turnId;
      client.call("turn.steer", { sessionId, text: "steerEXTRA" }, 6);
      expect(((await client.reply())["result"] as { sessionId: string }).sessionId).toBe(sessionId);
      await collectTurn(client, firstId);
      const secondItems = await collectTurn(client, `${sessionId}-t2`);
      expect(secondItems.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      const bodies = provider.requests.map((r) => JSON.stringify(r.body));
      expect(bodies[0]).toContain("rememberNB");
      expect(bodies[0]).toContain("firstQ");
      expect(bodies[1]).toContain("steerEXTRA");
      expect(bodies[1]!.split("rememberNB").length - 1).toBe(1);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("setModel rejects an unresolvable spec; setMode applies to the next turn", async () => {
    const provider = scripted([{ finalAnswer: "ok", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.setModel", { sessionId, model: "bogus-provider-xyz" }, 3);
      expect(((await client.reply())["error"] as { code: number }).code).toBe(-32602);
      client.call("sessions.setMode", { sessionId, mode: "plan" }, 4);
      expect((await client.reply())["result"]).toMatchObject({ sessionId, mode: "plan" });
      client.call("sessions.get", { sessionId }, 5);
      expect((await client.reply())["result"]).toMatchObject({ session: { sessionId, mode: "plan" } });
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("auto session completes a hash-verified write", async () => {
    const provider = scripted([
      {
        proposals: [{ tool: "write_file", args: { path: "a.txt", content: "hi" } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
      { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "auto");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await collectTurn(client, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
