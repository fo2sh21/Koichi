import { defaultCatalog } from "../src/tools/catalog.ts";
import { describe, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { readDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { runServeCommand } from "../src/daemon/serve.ts";

function freshStateDir(): string {
  return mkdtempSync(join(tmpdir(), "daemon-server-"));
}

function dial(endpoint: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect(endpoint);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

interface RpcClient {
  socket: Socket;
  call(method: string, params: unknown, id: number): void;
  notify(method: string, params: unknown): void;
  next(): Promise<Record<string, unknown>>;
  close(): void;
}

function attach(socket: Socket): RpcClient {
  const decoder = createLineDecoder();
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      const waiter = waiters.shift();
      if (waiter) waiter(msg);
      else queue.push(msg);
    }
  });
  return {
    socket,
    call(method, params, id): void {
      socket.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    },
    notify(method, params): void {
      socket.write(encodeMessage({ jsonrpc: "2.0", method, params }));
    },
    next(): Promise<Record<string, unknown>> {
      const msg = queue.shift();
      if (msg) return Promise.resolve(msg);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for daemon reply")), 5000);
        timers.add(timer);
        waiters.push((m) => {
          clearTimeout(timer);
          timers.delete(timer);
          resolve(m);
        });
      });
    },
    close(): void {
      socket.destroy();
    },
  };
}

function initialize(client: RpcClient, id = 1): void {
  client.call(
    "initialize",
    {
      protocolVersion: { min: 1, max: 1 },
      client: { name: "test", version: "0", kind: "human" },
      capabilities: [],
    },
    id,
  );
}

describe("daemon server", () => {
  test("socket handshake, unknown session, and lock exclusivity", async () => {
    const dir = freshStateDir();
    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir: dir, db });
    try {
      expect(typeof daemon.endpoint).toBe("string");
      expect(readDaemonEndpoint(dir)).toBe(daemon.endpoint);
      const client = attach(await dial(daemon.endpoint));
      initialize(client);
      const hello = await client.next();
      expect((hello["result"] as { protocolVersion: number }).protocolVersion).toBe(1);
      client.call("sessions.subscribe", { sessionId: "missing" }, 2);
      const missing = await client.next();
      expect((missing["error"] as { code: number }).code).toBe(-32003);
      client.close();
      const db2 = openLog(":memory:");
      await expect(startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir: dir, db: db2 })).rejects.toThrow("daemon already running");
      db2.close();
    } finally {
      await daemon.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
    expect(readDaemonEndpoint(dir)).toBeNull();
  });

  test("subscribe replays events over the socket", async () => {
    const dir = freshStateDir();
    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir: dir, db });
    try {
      daemon.sessions.add("s1", "r1");
      const prop = appendEvent(
        db,
        "r1",
        "tool.proposed",
        { nodeId: "n1", tool: "run_cmd", args: { command: "ls" } },
        { actor: "user" },
      );
      const client = attach(await dial(daemon.endpoint));
      initialize(client);
      await client.next();
      client.call("sessions.subscribe", { sessionId: "s1" }, 2);
      const subscribed = await client.next();
      expect((subscribed["result"] as { cursor: number }).cursor).toBe(prop.id);
      const ev0 = await client.next();
      expect((ev0["params"] as { cursor: number }).cursor).toBe(prop.id - 1);
      expect(((ev0["params"] as { item: { type: string } }).item).type).toBe("turn.started");
      const ev1 = await client.next();
      expect(((ev1["params"] as { item: { type: string } }).item).type).toBe("tool_call");
      client.call("sessions.unsubscribe", { sessionId: "s1" }, 3);
      const unsub = await client.next();
      expect(unsub["result"]).toEqual({ sessionId: "s1" });
      client.close();
    } finally {
      await daemon.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("idle daemon exits on its own", async () => {
    const dir = freshStateDir();
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir: dir, db, idleExitMs: 100, pollMs: 20 });
    try {
      await daemon.waitClosed();
      expect(readDaemonEndpoint(dir)).toBeNull();
    } finally {
      await daemon.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serve command exits on idle and reports the endpoint", async () => {
    const dir = freshStateDir();
    const db = openLog(":memory:");
    try {
      const out = await runServeCommand({ catalog: defaultCatalog(), stateDir: dir, db, idleExitMs: 100 });
      expect(out.exitCode).toBe(0);
      expect(typeof out.output).toBe("string");
      expect(readDaemonEndpoint(dir)).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
