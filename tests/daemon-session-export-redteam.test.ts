import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { openLog } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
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

async function exportText(client: Client, sessionId: string, id: number, format: "markdown" | "jsonl"): Promise<string> {
  const parts = new Map<number, string>();
  client.call("sessions.export", { sessionId, format }, id);
  await client.reply();
  for (;;) {
    const n = await client.notif();
    if (n.method === "export.chunk") {
      parts.set(n.params["index"] as number, n.params["chunk"] as string);
      continue;
    }
    if (n.method === "export.done") break;
  }
  return [...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c).join("");
}

describe("daemon-session-export-rewind", () => {
  describe("daemon session export follows rewind", () => {
    test("export after rewind lacks the cut marker and has the rewind line", async () => {
      const base = mkdtempSync(join(tmpdir(), "lma-export-rewind-"));
      dirs.push(base);
      const root = join(base, "proj");
      const stateDir = join(base, "state");
      mkdirSync(root, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      const provider = scripted([
        { finalAnswer: "kept-export-marker-aaa", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "cut-export-marker-bbb", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ]);
      const db = openLog(":memory:");
      const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
      const client = attach(await dial(daemon.endpoint));
      try {
        client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
        await client.reply();
        client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
        const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
        client.call("sessions.subscribe", { sessionId }, 3);
        await client.reply();
        const turn1 = await runTurn(client, sessionId, 11, "first kept-export-marker-aaa");
        const ckpt = createCheckpoint(db, turn1, { registry: defaultRegistry(), projectRoot: root, stateDir, label: "export-ckpt" });
        await runTurn(client, sessionId, 12, "second cut-export-marker-bbb");
        const out = await runSlash(client, sessionId, 13, `/rewind ${ckpt.checkpointId}`);
        expect(out).toContain(`Rewound to checkpoint ${ckpt.checkpointId}`);
        const md = await exportText(client, sessionId, 14, "markdown");
        expect(md).toContain("kept-export-marker-aaa");
        expect(md).not.toContain("cut-export-marker-bbb");
        expect(md).toContain(`Rewound to checkpoint ${ckpt.checkpointId}`);
        const jl = await exportText(client, sessionId, 15, "jsonl");
        expect(jl).toContain("kept-export-marker-aaa");
        expect(jl).not.toContain("cut-export-marker-bbb");
        expect(jl).toContain("command.output");
      } finally {
        client.close();
        await daemon.close();
      }
    });
  });
});
