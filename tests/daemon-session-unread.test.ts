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
  const daemon = await startDaemon({ stateDir, db, providerFactory: () => provider, pollMs: 25 });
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

describe("daemon session unread", () => {
  test("turn end with subscriber sets unread; session.read clears it", async () => {
    const { daemon, client, sessionId } = await setup([
      { finalAnswer: "first", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "hello" }, 4);
      const turnId = (resultOf(await client.reply())["turnId"] as string) ?? "";
      await waitTurnEnd(client, turnId);
      client.call("sessions.get", { sessionId }, 5);
      expect(sessionOf(await client.reply())["unread"]).toBe(true);
      client.call("session.read", { sessionId }, 6);
      expect(resultOf(await client.reply())["unread"]).toBe(false);
      client.call("sessions.get", { sessionId }, 7);
      expect(sessionOf(await client.reply())["unread"]).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("turn end with no subscribers auto-marks read", async () => {
    const { daemon, client, sessionId } = await setup([
      { finalAnswer: "solo", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      client.call("prompt", { sessionId, text: "hello" }, 3);
      await client.reply();
      for (;;) {
        client.call("sessions.get", { sessionId }, 4);
        const s = sessionOf(await client.reply());
        if (s["turnCount"] === 1) {
          expect(s["unread"]).toBe(false);
          break;
        }
        await Bun.sleep(50);
      }
    } finally {
      client.close();
      await daemon.close();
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
      client.call("session.read", { sessionId }, 5);
      await client.reply();
      const before = db.query("SELECT last_read AS lastRead FROM proj_sessions WHERE run_id = ?").get(sessionId) as {
        lastRead: number | null;
      };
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
      expect(after.lastRead).toBe(before.lastRead);
      client.call("sessions.get", { sessionId }, 8);
      expect(sessionOf(await client.reply())["unread"]).toBe(true);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
