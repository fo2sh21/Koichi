import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { EventItem } from "../src/protocol/events.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { startDaemon } from "../src/daemon/server.ts";
import type { Provider } from "../src/providers/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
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
  next(): Promise<Record<string, unknown>>;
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
      if (wi >= 0) waiters.splice(wi, 1)[0]!.res(msg);
      else buf.push(msg);
    }
  });
  function nextMatching(pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> {
    const i = buf.findIndex(pred);
    if (i >= 0) return Promise.resolve(buf.splice(i, 1)[0]!);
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
    next(): Promise<Record<string, unknown>> {
      return nextMatching(() => true);
    },
    close(): void {
      socket.destroy();
    },
  };
}

const ESC = String.fromCharCode(27);

async function setup(factory: () => Provider) {
  const base = mkdtempSync(join(tmpdir(), "lma-export-"));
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
  return { daemon, client, root, db };
}

async function secondClient(daemon: Awaited<ReturnType<typeof startDaemon>>): Promise<Client> {
  const client = attach(await dial(daemon.endpoint));
  client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t2", version: "0", kind: "human" }, capabilities: [] }, 1);
  await client.reply();
  return client;
}

function resultOf(msg: Record<string, unknown>): Record<string, unknown> {
  return msg["result"] as Record<string, unknown>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function notifSoon(client: Client, ms: number): Promise<{ method: string; params: Record<string, unknown> } | null> {
  return Promise.race([client.notif().then((n) => n), sleep(ms).then(() => null)]);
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

async function collectExport(client: Client): Promise<{ exportId: string; text: string; chunks: number; indexes: number[] }> {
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
  return { exportId, text: ordered, chunks: total, indexes: [...parts.keys()].sort((a, b) => a - b) };
}

function countLine(text: string, line: string): number {
  return text.split("\n").filter((l) => l === line).length;
}

describe("daemon session export", () => {
  test("reply arrives before the first export.chunk", async () => {
    const provider = scripted([{ finalAnswer: "exported answer", stopReason: "completed", tokensIn: 2, tokensOut: 4 }]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, "ordering probe");
      client.call("sessions.export", { sessionId, format: "markdown" }, 4);
      const first = await client.next();
      expect(first["id"]).toBe(4);
      expect((first["result"] as Record<string, unknown>)["sessionId"]).toBe(sessionId);
      const exportId = (first["result"] as Record<string, unknown>)["exportId"] as string;
      expect(typeof exportId).toBe("string");
      const second = await client.next();
      expect(second["method"]).toBe("export.chunk");
      expect(second["params"]).toMatchObject({ sessionId, exportId, index: 0 });
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("small chunk size gives increasing indexes and a matching done count", async () => {
    const provider = scripted([{ finalAnswer: "chunked answer", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, "chunk sizing");
      client.call("sessions.export", { sessionId, format: "markdown", chunkSize: 64 }, 4);
      const res = resultOf(await client.reply());
      const out = await collectExport(client);
      expect(out.exportId).toBe(String(res["exportId"]));
      expect(out.chunks).toBeGreaterThan(1);
      expect(out.indexes).toEqual(Array.from({ length: out.chunks }, (_, i) => i));
      expect(out.text).toContain("chunk sizing");
      expect(out.text).toContain("chunked answer");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("only the requester receives chunks", async () => {
    const provider = scripted([{ finalAnswer: "private answer", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, "audience check");
      const other = await secondClient(daemon);
      try {
        other.call("sessions.subscribe", { sessionId }, 10);
        await other.reply();
        client.call("sessions.export", { sessionId, format: "markdown" }, 4);
        await client.reply();
        const out = await collectExport(client);
        expect(out.chunks).toBeGreaterThan(0);
        const leaked = await notifSoon(other, 500);
        expect(leaked === null || (leaked.method !== "export.chunk" && leaked.method !== "export.done")).toBe(true);
      } finally {
        other.close();
      }
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("carried items appear once and same-blob repeats are kept", async () => {
    const provider = scripted((turn) =>
      turn === 0 || turn === 2
        ? { finalAnswer: "same answer", stopReason: "completed", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "different answer", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root, db } = await setup(() => provider);
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, "repeat me please");
      await runTurn(client, sessionId, 4, "something else");
      await runTurn(client, sessionId, 5, "repeat me please");
      const handovers = db
        .query("SELECT COUNT(*) AS n FROM events WHERE kind = 'session.handover'")
        .get() as { n: number };
      expect(handovers.n).toBeGreaterThanOrEqual(2);
      client.call("sessions.export", { sessionId, format: "markdown" }, 6);
      await client.reply();
      const out = await collectExport(client);
      expect(countLine(out.text, "repeat me please")).toBe(2);
      expect(countLine(out.text, "same answer")).toBe(2);
      expect(countLine(out.text, "different answer")).toBe(1);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("edit row, run_cmd row and ask resolution appear in markdown", async () => {
    const marker = "marker-export.txt";
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [
              { tool: "run_cmd", args: { command: `powershell -NoProfile -c "Set-Content -LiteralPath '${marker}' -Value done -NoNewline"` } },
              { tool: "read_file", args: { path: "target.txt" } },
              { tool: "edit_file", args: { path: "target.txt", old_string: "hello", new_string: "hi" } },
            ],
            stopReason: "continue",
            tokensIn: 1,
            tokensOut: 1,
          }
        : { finalAnswer: "tools done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root } = await setup(() => provider);
    try {
      writeFileSync(join(root, "target.txt"), "hello world\n");
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      client.call("sessions.subscribe", { sessionId }, 300);
      await client.reply();
      client.call("prompt", { sessionId, text: "change things" }, 3);
      const turnId = (resultOf(await client.reply())["turnId"] as string) ?? "";
      let rid = 1000;
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Record<string, unknown>;
        if (item["type"] === "ask.opened") {
          if (typeof item["argHash"] !== "string") break;
          client.call(
            "approvals.respond",
            { sessionId, askId: item["askId"], argHash: item["argHash"], decision: "once" },
            rid++,
          );
          expect((await client.reply())["result"]).toMatchObject({ accepted: true });
          continue;
        }
        if (item["type"] === "turn.ended" && item["turnId"] === turnId) break;
      }
      client.call("sessions.export", { sessionId, format: "markdown" }, 4);
      await client.reply();
      const out = await collectExport(client);
      expect(out.text).toContain("run_cmd");
      expect(out.text).toContain("Set-Content");
      expect(out.text).toMatch(/target\.txt \+\d+ -\d+/);
      expect(out.text).toContain("verifier passed");
      expect(out.text).toContain("resolved:");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("every JSONL body line parses as EventItem and reasoning is excluded", async () => {
    const provider = createStubProvider([
      stubTurn({ reasoning: { text: "private thought" }, text: "public answer", usage: { inputTokens: 1, outputTokens: 1 } }),
    ]);
    const { daemon, client, root } = await setup(() => provider);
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
      const kinds = new Set<string>();
      for (const line of lines.slice(1)) {
        const parsed = EventItem.safeParse(JSON.parse(line));
        expect(parsed.success).toBe(true);
        if (parsed.success) kinds.add(parsed.data.type);
      }
      expect(kinds.has("user_message")).toBe(true);
      expect(kinds.has("assistant_message")).toBe(true);
      expect(kinds.has("reasoning")).toBe(false);
      expect(out.text).not.toContain("private thought");
      client.call("sessions.export", { sessionId, format: "markdown" }, 5);
      await client.reply();
      const md = await collectExport(client);
      expect(md.text).not.toContain("private thought");
      expect(md.text).toContain("public answer");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("planted runtime secret is absent and escapes are stripped in both formats", async () => {
    const fakeKey = ["sk-ant-", "fake-key-12345"].join("");
    const provider = scripted([{ finalAnswer: "kept answer", stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, `leak ${fakeKey} here ${ESC}[31mred${ESC}[0m`);
      client.call("sessions.export", { sessionId, format: "markdown" }, 4);
      await client.reply();
      const md = await collectExport(client);
      expect(md.text).not.toContain(fakeKey);
      expect(md.text).not.toContain(ESC);
      expect(md.text).toContain("kept answer");
      client.call("sessions.export", { sessionId, format: "jsonl" }, 5);
      await client.reply();
      const js = await collectExport(client);
      expect(js.text).not.toContain(fakeKey);
      expect(js.text).not.toContain(ESC);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("disconnect mid-export logs no session.exported", async () => {
    const big = `payload ${"lorem ipsum dolor sit amet ".repeat(2000)}`;
    const provider = scripted([{ finalAnswer: big, stopReason: "completed", tokensIn: 1, tokensOut: 1 }]);
    const { daemon, client, root, db } = await setup(() => provider);
    try {
      client.call("sessions.create", { projectRoot: root, mode: "build" }, 2);
      const sessionId = (resultOf(await client.reply())["session"] as { sessionId: string }).sessionId;
      await runTurn(client, sessionId, 3, `big ${"question ".repeat(40)}`);
      client.call("sessions.export", { sessionId, format: "markdown", chunkSize: 8 }, 4);
      const res = resultOf(await client.reply());
      expect(typeof res["exportId"]).toBe("string");
      client.close();
      await sleep(2000);
      const kinds = readRun(db as unknown as Database, sessionId).map((e) => e.kind);
      expect(kinds).not.toContain("session.exported");
    } finally {
      try {
        client.close();
      } catch {}
      await daemon.close();
    }
  });
});
