import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { openLog, readRun } from "../src/core/event-log.ts";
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

async function setup(scripts: Parameters<typeof scripted>[0], mode: "build" | "auto" = "build") {
  const base = mkdtempSync(join(tmpdir(), "lma-unread-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const provider = scripted(scripts);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
  await client.reply();
  client.call("sessions.create", { projectRoot: root, mode }, 2);
  const sessionId = ((await client.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
  return { daemon, client, root, db, provider, sessionId };
}

function resultOf(msg: Record<string, unknown>): Record<string, unknown> {
  return msg["result"] as Record<string, unknown>;
}

function sessionOf(msg: Record<string, unknown>): Record<string, unknown> {
  return resultOf(msg)["session"] as Record<string, unknown>;
}

async function waitTurnEnd(client: Client, turnId: string): Promise<void> {
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId || item["type"] !== "turn.ended") continue;
    return;
  }
}

async function waitTurnCount(client: Client, sessionId: string, n: number): Promise<Record<string, unknown>> {
  for (;;) {
    client.call("sessions.get", { sessionId }, 900);
    const s = sessionOf(await client.reply());
    if ((s["turnCount"] as number) >= n) return s;
    await Bun.sleep(50);
  }
}

async function startRestarted(opts: Parameters<typeof startDaemon>[0]): Promise<Awaited<ReturnType<typeof startDaemon>>> {
  let last: unknown;
  for (let i = 0; i < 50; i++) {
    try {
      return await startDaemon(opts);
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw last;
}

describe("daemon session unread", () => {
  test("unobserved turn end sets unread; subscribe and session.read clear it", async () => {
    const { daemon, client, sessionId } = await setup([
      { finalAnswer: "first", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      client.call("prompt", { sessionId, text: "hello" }, 3);
      await client.reply();
      const s1 = await waitTurnCount(client, sessionId, 1);
      expect(s1["unread"]).toBe(true);
      client.call("sessions.subscribe", { sessionId }, 4);
      await client.reply();
      let cleared: Record<string, unknown> | null = null;
      for (let i = 0; i < 40; i++) {
        client.call("sessions.get", { sessionId }, 5);
        const s = sessionOf(await client.reply());
        if (s["unread"] === false) {
          cleared = s;
          break;
        }
        await Bun.sleep(50);
      }
      expect(cleared?.["unread"]).toBe(false);
      client.call("session.read", { sessionId }, 6);
      expect(resultOf(await client.reply())["unread"]).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("observed turn end auto-marks read while a subscriber watches", async () => {
    const { daemon, client, sessionId } = await setup([
      { finalAnswer: "watched", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "hello" }, 4);
      const turnId = (resultOf(await client.reply())["turnId"] as string) ?? "";
      await waitTurnEnd(client, turnId);
      client.call("sessions.get", { sessionId }, 5);
      expect(sessionOf(await client.reply())["unread"]).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("unread survives a daemon restart", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-unread-restart-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const dbPath = join(base, "runs.db");
    const provider = scripted([{ finalAnswer: "unseen", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, dbPath, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    let sessionId = "";
    try {
      client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
      await client.reply();
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      sessionId = ((await client.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      client.call("prompt", { sessionId, text: "hello" }, 3);
      await client.reply();
      const s1 = await waitTurnCount(client, sessionId, 1);
      expect(s1["unread"]).toBe(true);
    } finally {
      client.close();
      await daemon.close();
    }
    const daemon2 = await startRestarted({ catalog: defaultCatalog(), requireAuth: false, stateDir, dbPath, providerFactory: () => provider, pollMs: 25 });
    const client2 = attach(await dial(daemon2.endpoint));
    try {
      client2.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
      await client2.reply();
      client2.call("sessions.list", {}, 2);
      const sessions = (resultOf(await client2.reply())["sessions"] as Record<string, unknown>[]);
      expect(sessions.map((s) => s["unread"])).toEqual([true]);
    } finally {
      client2.close();
      await daemon2.close();
    }
  });

  test("read set survives forced compaction", async () => {
    const big = "z".repeat(400_000);
    const { daemon, client, sessionId, db } = await setup(
      [
        {
          proposals: [{ tool: "write_file", args: { path: "big.txt", content: big } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "before compact", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "## Goal\nx\n## Done\ny\n## Decisions\nz\n## Files touched\nw\n## Failed attempts\nv\n## Open problems\nu\n## Next\nt", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "after compact", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ] as Parameters<typeof scripted>[0],
      "auto",
    );
    try {
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write the big file" }, 4);
      const turn1 = (resultOf(await client.reply())["turnId"] as string) ?? "";
      await waitTurnEnd(client, turn1);
      const before = db.query("SELECT last_read AS lastRead FROM proj_sessions WHERE run_id = ?").get(sessionId) as {
        lastRead: number | null;
      };
      expect(before.lastRead).toBeGreaterThan(0);
      client.call("prompt", { sessionId, text: "/compact" }, 6);
      expect(resultOf(await client.reply())["disposition"]).toBe("handled");
      client.call("prompt", { sessionId, text: "again" }, 7);
      const turn2 = (resultOf(await client.reply())["turnId"] as string) ?? "";
      await waitTurnEnd(client, turn2);
      const kinds = readRun(db as unknown as Parameters<typeof readRun>[0], turn2).map((e) => e.kind);
      expect(kinds.some((k) => k.includes("compact"))).toBe(true);
      const after = db.query("SELECT last_read AS lastRead FROM proj_sessions WHERE run_id = ?").get(sessionId) as {
        lastRead: number | null;
      };
      expect(after.lastRead).toBeGreaterThanOrEqual(before.lastRead ?? 0);
      client.call("sessions.get", { sessionId }, 8);
      expect(sessionOf(await client.reply())["unread"]).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});

describe("daemon-session-rewind", () => {
  test("a turn paused on an ask marks the session unread", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-rewind-pause-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const provider = scripted([
      {
        proposals: [{ tool: "ask_user", args: { question: "Pick one?", options: ["A", "B"] } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
      { finalAnswer: "picked", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ] as Parameters<typeof scripted>[0]);
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    try {
      client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
      await client.reply();
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sid = ((await client.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      client.call("prompt", { sessionId: sid, text: "decide" }, 3);
      const turnId = resultOf(await client.reply())["turnId"] as string;
      let askId = "";
      for (let i = 0; i < 200 && askId === ""; i++) {
        const prop = readRun(db, turnId).find((e) => {
          if (e.kind !== "tool.proposed") return false;
          try {
            return (JSON.parse(e.payload) as { tool?: string }).tool === "ask_user";
          } catch {
            return false;
          }
        });
        if (prop) askId = `p${prop.id}`;
        else await Bun.sleep(50);
      }
      expect(askId.length).toBeGreaterThan(0);
      let unread: unknown = null;
      for (let i = 0; i < 40; i++) {
        client.call("sessions.get", { sessionId: sid }, 4);
        const s = (resultOf(await client.reply())["session"] as Record<string, unknown>)["unread"];
        if (s === true) {
          unread = s;
          break;
        }
        await Bun.sleep(50);
      }
      expect(unread).toBe(true);
      client.call("askUser.respond", { sessionId: sid, askId, answer: "A" }, 5);
      await client.reply();
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
