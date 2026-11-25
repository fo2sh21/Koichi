import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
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

const ESC = String.fromCharCode(27);

async function setup() {
  const base = mkdtempSync(join(tmpdir(), "lma-export-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const provider = scripted([
    { finalAnswer: "exported answer", stopReason: "completed", tokensIn: 2, tokensOut: 4 },
  ]);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ stateDir, db, providerFactory: () => provider, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
  await client.reply();
  return { daemon, client, root, db };
}

function resultOf(msg: Record<string, unknown>): Record<string, unknown> {
  return msg["result"] as Record<string, unknown>;
}

async function runTurn(client: Client, sessionId: string, id: number, text: string): Promise<string> {
  client.call("sessions.subscribe", { sessionId }, id * 100);
  await client.reply();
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

async function collectExport(client: Client): Promise<{ exportId: string; text: string; chunks: number }> {
  const parts = new Map<number, string>();
  let exportId = "";
  let total = -1;
  for (;;) {
    const n = await client.notif();
    if (n.method === "export.chunk") {
      exportId = n.params["exportId"] as string;
      parts.set(n.params["index"] as number, n.params["chunk"] as string);
      continue;
    }
    if (n.method === "export.done") {
      exportId = n.params["exportId"] as string;
      total = n.params["chunks"] as number;
      break;
    }
  }
  const ordered = [...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c).join("");
  return { exportId, text: ordered, chunks: total };
}

describe("daemon session export", () => {
  test("markdown streams scrubbed chunks then done and logs session.exported", async () => {
    const { daemon, client, root, db } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      const fakeKey = ["sk-ant-", "fake-key-12345"].join("");
      await runTurn(client, sessionId, 3, `please export this ${ESC}[31mred${ESC}[0m ${fakeKey}`);
      client.call("sessions.export", { sessionId, format: "markdown" }, 4);
      const res = resultOf(await client.reply());
      expect(res["sessionId"]).toBe(sessionId);
      expect(typeof res["exportId"]).toBe("string");
      const out = await collectExport(client);
      expect(out.exportId).toBe(String(res["exportId"]));
      expect(out.chunks).toBeGreaterThan(0);
      expect(out.text).toContain("please export this");
      expect(out.text).toContain("exported answer");
      expect(out.text).toContain("mode: build");
      expect(out.text).toContain("turns: 1");
      expect(out.text).not.toContain(ESC);
      expect(out.text).not.toContain(fakeKey);
      const kinds = readRun(db as unknown as Database, sessionId).map((e) => e.kind);
      expect(kinds).toContain("session.exported");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("jsonl lines carry seq, kind, at and text", async () => {
    const { daemon, client, root } = await setup();
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, "jsonl check");
      client.call("sessions.export", { sessionId, format: "jsonl" }, 4);
      await client.reply();
      const out = await collectExport(client);
      const lines = out.text.trim().split("\n");
      expect(lines.length).toBeGreaterThan(1);
      const header = JSON.parse(lines[0]!) as Record<string, unknown>;
      expect(header["v"]).toBe(1);
      expect(header["sessionId"]).toBe(sessionId);
      expect(typeof header["exportedAt"]).toBe("number");
      expect(typeof header["session"]).toBe("object");
      const body = lines.slice(1);
      for (const line of body) {
        const rec = JSON.parse(line) as Record<string, unknown>;
        expect(typeof rec["seq"]).toBe("number");
        expect(typeof rec["kind"]).toBe("string");
        expect(typeof rec["at"]).toBe("string");
        expect(typeof rec["runId"]).toBe("string");
        if ("text" in rec) expect(typeof rec["text"]).toBe("string");
      }
      const kinds = new Set(body.map((l) => (JSON.parse(l) as { kind: string }).kind));
      expect(kinds.has("user_message")).toBe(true);
      expect(kinds.has("assistant_message")).toBe(true);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
