import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { saveDetachedRecords, type BgRecord } from "../src/tools/run_cmd/bg-store.ts";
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
  const base = mkdtempSync(join(tmpdir(), "lma-cmd-"));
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
  client.call("sessions.subscribe", { sessionId }, 3);
  await client.reply();
  return { daemon, client, root, stateDir, db: db as unknown as Database, sessionId };
}

function resultOf(msg: Record<string, unknown>): Record<string, unknown> {
  return msg["result"] as Record<string, unknown>;
}

function errorOf(msg: Record<string, unknown>): { code: number; message: string } {
  return msg["error"] as { code: number; message: string };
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
  expect(res["disposition"]).toBe("handled");
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["type"] !== "command.output") continue;
    return (item["text"] as string) ?? "";
  }
}

describe("daemon session commands", () => {
  test("commands.list reports builtins; usage.get reports turn tokens", async () => {
    const { daemon, client, sessionId } = await setup([
      { finalAnswer: "done", stopReason: "completed", tokensIn: 3, tokensOut: 7 },
    ]);
    try {
      client.call("commands.list", {}, 10);
      const names = (resultOf(await client.reply())["commands"] as { name: string }[]).map((c) => c.name);
      for (const want of ["/compact", "/rewind", "/tasks", "/cost", "/recap", "/btw"]) expect(names).toContain(want);
      await runTurn(client, sessionId, 11, "hello");
      client.call("usage.get", { sessionId }, 12);
      const usage = resultOf(await client.reply());
      const tokens = usage["tokens"] as { input: number; output: number; total: number };
      expect(tokens.total).toBe(tokens.input + tokens.output);
      expect((usage["cost"] as { amount: number; currency: string }).currency).toBe("USD");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("cost, tasks, recap, btw outputs stream as command.output", async () => {
    const { daemon, client, sessionId } = await setup([
      { finalAnswer: "first answer", stopReason: "completed", tokensIn: 2, tokensOut: 4 },
    ]);
    try {
      await runTurn(client, sessionId, 11, "hello");
      expect(await runSlash(client, sessionId, 12, "/cost")).toContain("Tokens");
      expect(await runSlash(client, sessionId, 13, "/tasks")).toContain("No background tasks");
      const recap = await runSlash(client, sessionId, 14, "/recap");
      expect(recap).toContain("Turn 1");
      expect(recap).toContain("completed");
      expect(recap).toContain("Tools: none");
      expect(recap).toContain("Cost:");
      expect(await runSlash(client, sessionId, 15, "/btw remember the zebra")).toContain("Noted");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("unknown and arg-less commands are invalid_params", async () => {
    const { daemon, client, sessionId } = await setup([
      { finalAnswer: "x", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      for (const [id, text] of [[11, "/frobnicate"], [12, "/btw"], [13, "/rewind"], [14, "/rewind abc"], [15, "/rewind 99999"]] as const) {
        client.call("prompt", { sessionId, text }, id);
        expect(errorOf(await client.reply()).code).toBe(-32602);
      }
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("double slash starts a model turn with one slash stripped", async () => {
    const { daemon, client, sessionId } = await setup([
      { finalAnswer: "x", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      client.call("prompt", { sessionId, text: "//not-a-command" }, 11);
      const res = resultOf(await client.reply());
      expect(res["disposition"]).toBe("started");
      const turnId = res["turnId"] as string;
      expect(typeof turnId).toBe("string");
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== turnId || item["type"] !== "turn.ended") continue;
        break;
      }
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("compact needs a turn, then schedules", async () => {
    const { daemon, client, sessionId } = await setup([
      { finalAnswer: "x", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      client.call("prompt", { sessionId, text: "/compact" }, 11);
      expect(errorOf(await client.reply()).code).toBe(-32005);
      await runTurn(client, sessionId, 12, "hello");
      expect(await runSlash(client, sessionId, 13, "/compact")).toContain("scheduled");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("slash refused while a turn is paused", async () => {
    const providerScripts = [
      {
        proposals: [{ tool: "ask_user", args: { question: "Which option?", options: ["A", "B"] } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
      { finalAnswer: "picked", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ] as Parameters<typeof scripted>[0];
    const { daemon, client, sessionId } = await setup(providerScripts);
    try {
      client.call("prompt", { sessionId, text: "decide" }, 11);
      const turnId = (resultOf(await client.reply())["turnId"] as string) ?? "";
      let askId = "";
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Record<string, unknown>;
        if (item["type"] === "ask.opened") {
          askId = item["askId"] as string;
          break;
        }
      }
      client.call("prompt", { sessionId, text: "/cost" }, 12);
      expect(errorOf(await client.reply()).code).toBe(-32005);
      client.call("askUser.respond", { sessionId, askId, answer: "B" }, 13);
      await client.reply();
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== turnId || item["type"] !== "turn.ended") continue;
        break;
      }
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("rewind restores files, cuts later transcript, logs session.rewound", async () => {
    const { daemon, client, root, stateDir, db, sessionId } = await setup(
      [
        {
          proposals: [{ tool: "write_file", args: { path: "w.txt", content: "v1" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "first-marker-word", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "second-turn-marker", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ] as Parameters<typeof scripted>[0],
      "auto",
    );
    try {
      const turn1 = await runTurn(client, sessionId, 11, "write it");
      expect(readFileSync(join(root, "w.txt"), "utf8")).toBe("v1");
      const ckpt = createCheckpoint(db, turn1, { registry: defaultRegistry(), projectRoot: root, stateDir, label: "test-ckpt" });
      const turn2 = await runTurn(client, sessionId, 12, "again");
      const out = await runSlash(client, sessionId, 13, `/rewind ${ckpt.checkpointId}`);
      expect(out).toContain(`Rewound to checkpoint ${ckpt.checkpointId}`);
      const rewound = readRun(db, sessionId).filter((e) => e.kind === "session.rewound");
      expect(rewound.length).toBeGreaterThan(0);
      const payload = JSON.parse(rewound[rewound.length - 1]!.payload) as { runId: string; cutSeq: number };
      expect(payload.runId).toBe(turn1);
      expect(typeof payload.cutSeq).toBe("number");
      for (const runId of [turn1, turn2]) {
        expect(readRun(db, runId).some((e) => e.kind === "transcript.rewrite")).toBe(false);
      }
      const turn3 = await runTurn(client, sessionId, 14, "third");
      const handover = readRun(db, turn3).find((e) => e.kind === "session.handover");
      expect(handover).toBeDefined();
      const hp = JSON.parse(handover!.payload) as { fromRunId: string; cut?: { seq: number } };
      expect(hp.fromRunId).toBe(turn1);
      expect(hp.cut?.seq).toBe(payload.cutSeq);
      expect(readRun(db, turn3).some((e) => e.kind === "transcript.rewrite")).toBe(false);
      client.call("rewind.list", { sessionId }, 15);
      const listed = (resultOf(await client.reply())["checkpoints"] as { checkpointId: string }[]).map((c) => c.checkpointId);
      expect(listed).toContain(String(ckpt.checkpointId));
      const recap = await runSlash(client, sessionId, 16, "/recap");
      expect(recap).toContain("Turn 1");
      expect(recap).toContain("Turn 2");
      expect(recap).toContain("w.txt");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("rewind blocked on external drift leaves transcript alone", async () => {
    const { daemon, client, root, stateDir, db, sessionId } = await setup(
      [
        {
          proposals: [{ tool: "write_file", args: { path: "drift.txt", content: "v1" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "alpha-one", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        {
          proposals: [{ tool: "write_file", args: { path: "drift.txt", content: "v2" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "beta-two", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ] as Parameters<typeof scripted>[0],
      "auto",
    );
    try {
      const turn1 = await runTurn(client, sessionId, 11, "write v1");
      const ckpt = createCheckpoint(db, turn1, { registry: defaultRegistry(), projectRoot: root, stateDir, label: "drift-ckpt" });
      await runTurn(client, sessionId, 12, "write v2");
      appendFileSync(join(root, "drift.txt"), "\nexternal drift");
      client.call("prompt", { sessionId, text: `/rewind ${ckpt.checkpointId}` }, 13);
      const err = errorOf(await client.reply());
      expect(err.code).toBe(-32005);
      expect(err.message.toLowerCase()).toContain("blocked");
      client.call("sessions.search", { query: "beta-two" }, 14);
      expect(((await client.reply())["result"] as { hits: unknown[] }).hits.length).toBeGreaterThan(0);
      expect(readFileSync(join(root, "drift.txt"), "utf8")).toContain("external drift");
    } finally {
      client.close();
      await daemon.close();
    }
  });
});

describe("daemon-session-rewind", () => {
  test("/tasks shows this session's process and not another session's", async () => {
    const { daemon, client, stateDir, sessionId } = await setup([
      { finalAnswer: "x", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    try {
      client.call("sessions.create", { projectRoot: "/", mode: "build" }, 10);
      const otherId = ((await client.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      const rec = (handle: string, runId: string): BgRecord => ({
        handle,
        pid: 424242,
        runId,
        background: "detached",
        command: `sleep-${handle}`,
        cwd: "/",
        startedAtMs: Date.now(),
        image: "img",
      });
      saveDetachedRecords(stateDir, [rec("bg-aaa", sessionId), rec("bg-bbb", otherId)]);
      const out = await runSlash(client, sessionId, 11, "/tasks");
      expect(out).toContain("bg-aaa");
      expect(out).not.toContain("bg-bbb");
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
