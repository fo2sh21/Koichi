import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { openLog } from "../src/core/event-log.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted, type ScriptedTurn } from "./scripted-provider.ts";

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

async function setup(script: ScriptedTurn[] = [
  { finalAnswer: "zebra stripes answer", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
  { finalAnswer: "sharedword second turn", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
  { finalAnswer: "third turn answer", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
]) {
  const base = mkdtempSync(join(tmpdir(), "lma-search-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const provider = scripted(script);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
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

  test("empty queries are invalid_params but fts-hostile input searches fine", async () => {
    const { daemon, client, root } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      await client.reply();
      client.call("sessions.search", { query: "   " }, 3);
      expect(errorOf(await client.reply()).code).toBe(-32602);
      client.call("sessions.search", { query: 'foo-bar "x' }, 4);
      const res = resultOf(await client.reply());
      expect(Array.isArray(res["hits"])).toBe(true);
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

  test("a message repeated in turns 1 and 3 gives two hits after two handovers", async () => {
    const { daemon, client, root } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, "repeatme alpha markers");
      await runTurn(client, sessionId, 4, "second question");
      await runTurn(client, sessionId, 5, "repeatme alpha markers again");
      client.call("sessions.search", { query: "repeatme" }, 6);
      const hits = resultOf(await client.reply())["hits"] as { sessionId: string; cursor: number }[];
      expect(hits.length).toBe(2);
      for (const h of hits) expect(h.sessionId).toBe(sessionId);
      client.call("sessions.search", { query: "zebra" }, 7);
      expect((resultOf(await client.reply())["hits"] as unknown[]).length).toBe(1);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("the same text in two sessions gives one hit per session and honours limit", async () => {
    const { daemon, client, root } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const first = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, first, 3, "pineapple shared query");
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 4);
      const second = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, second, 5, "pineapple shared query");
      client.call("sessions.search", { query: "pineapple" }, 6);
      const hits = resultOf(await client.reply())["hits"] as { sessionId: string }[];
      expect(new Set(hits.map((h) => h.sessionId))).toEqual(new Set([first, second]));
      client.call("sessions.search", { query: "pineapple", limit: 1 }, 7);
      expect((resultOf(await client.reply())["hits"] as unknown[]).length).toBe(1);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("deleted sessions are excluded and archived sessions are included", async () => {
    const { daemon, client, root } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const gone = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, gone, 3, "deleteme marker words");
      client.call("sessions.delete", { sessionId: gone }, 4);
      await client.reply();
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 5);
      const kept = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, kept, 6, "archiveme marker words");
      client.call("sessions.archive", { sessionId: kept }, 7);
      await client.reply();
      client.call("sessions.search", { query: "deleteme" }, 8);
      expect(resultOf(await client.reply())["hits"]).toEqual([]);
      client.call("sessions.search", { query: "archiveme" }, 9);
      const hits = resultOf(await client.reply())["hits"] as { sessionId: string }[];
      expect(hits.length).toBe(1);
      expect(hits[0].sessionId).toBe(kept);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("snippets strip terminal escapes", async () => {
    const { daemon, client, root } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, "paint redword \u001b[31mbright\u001b[0m end");
      client.call("sessions.search", { query: "redword bright" }, 4);
      const hits = resultOf(await client.reply())["hits"] as { snippet: string }[];
      expect(hits.length).toBe(1);
      expect(hits[0].snippet).toContain("redword");
      expect(hits[0].snippet).toContain("bright");
      expect(hits[0].snippet.includes("\u001b")).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
