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
        resolvers.splice(wi, 1)[0]!(msg);
      } else buf.push(msg);
    }
  });
  function nextMatching(pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const i = buf.findIndex(pred);
    if (i >= 0) return Promise.resolve(buf.splice(i, 1)[0]!);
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
  if (res["disposition"] !== "handled") throw new Error(`slash not handled: ${text}`);
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["type"] !== "command.output") continue;
    return (item["text"] as string) ?? "";
  }
}

async function sleepMs(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe("compact survives daemon restart", () => {
  test("/compact then restart then prompt compacts the next turn", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-compact-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const big = `compact-seed ${"x".repeat(500_000)}`;
    const provider = scripted(() => ({
      finalAnswer: ["## Goal", "g", "## Done", "d", "## Decisions", "c", "## Files touched", "f", "## Failed attempts", "n", "## Open problems", "o", "## Next", "x"].join("\n"),
      stopReason: "completed",
      tokensIn: 5,
      tokensOut: 50,
    }));
    const dbPath = join(base, "log.db");
    const db = openLog(dbPath);
    const daemon1 = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client1 = attach(await dial(daemon1.endpoint));
    let sessionId = "";
    try {
      client1.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
      await client1.reply();
      client1.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      sessionId = (resultOf(await client1.reply())["session"] as { sessionId: string }).sessionId;
      client1.call("sessions.subscribe", { sessionId }, 3);
      await client1.reply();
      await runTurn(client1, sessionId, 11, big);
      const out = await runSlash(client1, sessionId, 12, "/compact");
      expect(out).toContain("scheduled");
    } finally {
      client1.close();
      await daemon1.close();
      await sleepMs(500);
    }
    const daemon2 = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client2 = attach(await dial(daemon2.endpoint));
    try {
      client2.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
      await client2.reply();
      client2.call("sessions.subscribe", { sessionId }, 3);
      await client2.reply();
      const turn2 = await runTurn(client2, sessionId, 21, "follow-up after restart");
      const compacted = readRun(db, turn2).filter((e) => e.kind === "governor.compacted");
      expect(compacted.length).toBeGreaterThan(0);
    } finally {
      client2.close();
      await daemon2.close();
    }
  });
});
