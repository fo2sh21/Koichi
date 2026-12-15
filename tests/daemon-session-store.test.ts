import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  const base = mkdtempSync(join(tmpdir(), "lma-store-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
  await client.reply();
  return { daemon, client, root, stateDir, db };
}

function resultOf(msg: Record<string, unknown>): Record<string, unknown> {
  return msg["result"] as Record<string, unknown>;
}

function errorOf(msg: Record<string, unknown>): { code: number; message: string } {
  return msg["error"] as { code: number; message: string };
}

async function createSession(client: Client, id: number, root: string, extra?: Record<string, unknown>): Promise<string> {
  client.call("sessions.create", { projectRoot: root, mode: "build", ...extra }, id);
  const res = await client.reply();
  return (resultOf(res)["session"] as { sessionId: string }).sessionId;
}

describe("daemon session store", () => {
  test("lifecycle: rename, archive filter, unarchive, delete, paging", async () => {
    const { daemon, client, root } = await setup(() => scripted([]));
    try {
      const a = await createSession(client, 2, root, { title: "alpha" });
      const b = await createSession(client, 3, root);
      client.call("sessions.rename", { sessionId: b, title: "beta" }, 4);
      expect((resultOf(await client.reply())["session"] as { title: string }).title).toBe("beta");
      client.call("sessions.archive", { sessionId: a }, 5);
      expect((resultOf(await client.reply())["session"] as { archived: boolean }).archived).toBe(true);
      client.call("sessions.list", { archived: false }, 6);
      let listed = resultOf(await client.reply())["sessions"] as { sessionId: string }[];
      expect(listed.map((s) => s.sessionId)).toEqual([b]);
      client.call("sessions.list", { archived: true }, 7);
      listed = resultOf(await client.reply())["sessions"] as { sessionId: string }[];
      expect(listed.map((s) => s.sessionId)).toEqual([a]);
      client.call("sessions.unarchive", { sessionId: a }, 8);
      expect("archived" in (resultOf(await client.reply())["session"] as object)).toBe(false);
      client.call("sessions.list", { limit: 1 }, 9);
      const page = resultOf(await client.reply());
      expect((page["sessions"] as unknown[]).length).toBe(1);
      expect(typeof page["next"]).toBe("string");
      client.call("sessions.list", { limit: 1, before: page["next"] as string }, 10);
      const page2 = resultOf(await client.reply());
      expect((page2["sessions"] as unknown[]).length).toBe(1);
      expect(page2["next"] ?? null).toBeNull();
      client.call("sessions.delete", { sessionId: a }, 11);
      expect(resultOf(await client.reply())).toEqual({ sessionId: a });
      client.call("sessions.get", { sessionId: a }, 12);
      expect(errorOf(await client.reply()).code).toBe(-32003);
      client.call("sessions.list", {}, 13);
      listed = resultOf(await client.reply())["sessions"] as { sessionId: string }[];
      expect(listed.map((s) => s.sessionId)).toEqual([b]);
      client.call("sessions.rename", { sessionId: a, title: "ghost" }, 14);
      expect(errorOf(await client.reply()).code).toBe(-32003);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("title derives from the first prompt; create title and rename win", async () => {
    const provider = scripted([
      { finalAnswer: "done", stopReason: "completed" },
      { finalAnswer: "kept done", stopReason: "completed" },
    ]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      const s = await createSession(client, 2, root);
      client.call("sessions.subscribe", { sessionId: s }, 3);
      await client.reply();
      client.call("prompt", { sessionId: s, text: "Fix the login bug\nsecond line here" }, 4);
      const started = await client.reply();
      const turnId = (resultOf(started)["turnId"] as string) ?? "";
      expect(typeof turnId).toBe("string");
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== turnId || item["type"] !== "turn.ended") continue;
        break;
      }
      client.call("sessions.get", { sessionId: s }, 5);
      expect((resultOf(await client.reply())["session"] as { title: string }).title).toBe("Fix the login bug");
      client.call("sessions.rename", { sessionId: s, title: "Manual" }, 6);
      await client.reply();
      const t = await createSession(client, 7, root, { title: "kept" });
      client.call("sessions.subscribe", { sessionId: t }, 8);
      await client.reply();
      client.call("prompt", { sessionId: t, text: "other text" }, 9);
      const startedT = resultOf(await client.reply())["turnId"] as string;
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== startedT || item["type"] !== "turn.ended") continue;
        break;
      }
      client.call("sessions.get", { sessionId: t }, 10);
      expect((resultOf(await client.reply())["session"] as { title: string }).title).toBe("kept");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("long first lines truncate to 80 chars", async () => {
    const provider = scripted([
      { finalAnswer: "one", stopReason: "completed" },
      { finalAnswer: "two", stopReason: "completed" },
    ]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      const s = await createSession(client, 2, root);
      client.call("prompt", { sessionId: s, text: `${"x".repeat(200)}\nsecond` }, 3);
      await client.reply();
      client.call("sessions.get", { sessionId: s }, 4);
      const first = await client.reply();
      expect(((resultOf(first)["session"] as { title: string }).title).length).toBe(80);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("delete while running is invalid_state; search and export work while running", async () => {
    const { daemon, client, root } = await setup(hangingProvider);
    try {
      const s = await createSession(client, 2, root);
      client.call("prompt", { sessionId: s, text: "hang" }, 3);
      await client.reply();
      client.call("sessions.delete", { sessionId: s }, 4);
      expect(errorOf(await client.reply()).code).toBe(-32005);
      client.call("sessions.search", { query: "hang" }, 5);
      expect(Array.isArray((resultOf(await client.reply()) as { hits: unknown }).hits)).toBe(true);
      client.call("sessions.export", { sessionId: s, format: "markdown" }, 6);
      expect(Object.keys(resultOf(await client.reply())).sort()).toEqual(["exportId", "sessionId"]);
      client.call("sessions.list", { query: "hang" }, 7);
      expect(errorOf(await client.reply()).code).toBe(-32602);
      client.call("turn.interrupt", { sessionId: s }, 8);
      await client.reply();
      client.call("sessions.delete", { sessionId: s }, 9);
      expect(resultOf(await client.reply())).toEqual({ sessionId: s });
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("rename of a missing session is not_found; setMode persists", async () => {
    const { daemon, client, root } = await setup(() => scripted([]));
    try {
      client.call("sessions.rename", { sessionId: "nope", title: "x" }, 2);
      expect(errorOf(await client.reply()).code).toBe(-32003);
      const s = await createSession(client, 3, root);
      client.call("sessions.setMode", { sessionId: s, mode: "plan" }, 4);
      await client.reply();
      client.call("sessions.get", { sessionId: s }, 5);
      expect((resultOf(await client.reply())["session"] as { mode: string }).mode).toBe("plan");
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
