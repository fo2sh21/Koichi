import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  const base = mkdtempSync(join(tmpdir(), "lma-rewind-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const provider = scripted(scripts);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  client.call("initialize", { protocolVersion: { min: 1, max: 1 }, client: { name: "t", version: "0", kind: "human" }, capabilities: [] }, 1);
  await client.reply();
  client.call("sessions.create", { projectRoot: root, mode }, 2);
  const sessionId = ((await client.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
  client.call("sessions.subscribe", { sessionId }, 3);
  await client.reply();
  return { daemon, client, root, stateDir, db: db as unknown as Database, provider, sessionId };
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

describe("daemon session rewind", () => {
  test("rewind to a turn-1 checkpoint restores both files and cuts the next handover", async () => {
    const { daemon, client, root, stateDir, db, provider, sessionId } = await setup(
      [
        {
          proposals: [{ tool: "write_file", args: { path: "a.txt", content: "v1" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "alpha-marker", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        {
          proposals: [{ tool: "read_file", args: { path: "c.txt" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        {
          proposals: [{ tool: "write_file", args: { path: "b.txt", content: "v2" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "beta-marker", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        {
          proposals: [{ tool: "write_file", args: { path: "c.txt", content: "v3-model" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "gamma-done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ] as Parameters<typeof scripted>[0],
      "auto",
    );
    try {
      writeFileSync(join(root, "c.txt"), "c0");
      const turn1 = await runTurn(client, sessionId, 11, "write a");
      const ckpt = createCheckpoint(db, turn1, { projectRoot: root, stateDir, label: "t1-ckpt" });
      await runTurn(client, sessionId, 12, "read c and write b");
      expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("v2");
      const out = await runSlash(client, sessionId, 13, `/rewind ${ckpt.checkpointId}`);
      expect(out).toContain(`Rewound to checkpoint ${ckpt.checkpointId}`);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v1");
      expect(existsSync(join(root, "b.txt"))).toBe(false);
      expect(readFileSync(join(root, "c.txt"), "utf8")).toBe("c0");
      const rewound = readRun(db, sessionId).filter((e) => e.kind === "session.rewound");
      expect(rewound.length).toBeGreaterThan(0);
      const cut = JSON.parse(rewound[rewound.length - 1]!.payload) as { runId: string; cutSeq: number };
      expect(cut.runId).toBe(turn1);
      const turn3 = await runTurn(client, sessionId, 14, "write c without reading");
      const handover = readRun(db, turn3).find((e) => e.kind === "session.handover");
      expect(handover).toBeDefined();
      const hp = JSON.parse(handover!.payload) as { fromRunId: string; cut?: { seq: number } };
      expect(hp.fromRunId).toBe(turn1);
      expect(hp.cut?.seq).toBe(cut.cutSeq);
      const body = JSON.stringify(provider.requests[provider.requests.length - 2]?.body ?? {});
      expect(body).toContain("alpha-marker");
      expect(body).not.toContain("beta-marker");
      const denied = readRun(db, turn3)
        .filter((e) => e.kind === "tool.denied")
        .map((e) => (JSON.parse(e.payload) as { reason: string }).reason);
      expect(denied.some((r) => r.includes("before writing it"))).toBe(true);
      for (const runId of [turn1, turn3]) {
        expect(readRun(db, runId).some((e) => e.kind === "transcript.rewrite")).toBe(false);
      }
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("a later turn's edit made before its own first checkpoint is restored too", async () => {
    const { daemon, client, root, stateDir, db, sessionId } = await setup(
      [
        {
          proposals: [{ tool: "write_file", args: { path: "a.txt", content: "v1" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "one", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        {
          proposals: [{ tool: "write_file", args: { path: "b.txt", content: "v2" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "two", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ] as Parameters<typeof scripted>[0],
      "auto",
    );
    try {
      const turn1 = await runTurn(client, sessionId, 11, "write a");
      const ckpt = createCheckpoint(db, turn1, { projectRoot: root, stateDir, label: "t1-ckpt" });
      const turn2 = await runTurn(client, sessionId, 12, "write b");
      createCheckpoint(db, turn2, { projectRoot: root, stateDir, label: "t2-late" });
      const out = await runSlash(client, sessionId, 13, `/rewind ${ckpt.checkpointId}`);
      expect(out).toContain(`Rewound to checkpoint ${ckpt.checkpointId}`);
      expect(existsSync(join(root, "b.txt"))).toBe(false);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v1");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("blocked rollback makes rewind.apply answer invalid_state", async () => {
    const { daemon, client, root, stateDir, db, sessionId } = await setup(
      [
        {
          proposals: [{ tool: "write_file", args: { path: "d.txt", content: "v1" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "one", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ] as Parameters<typeof scripted>[0],
      "auto",
    );
    try {
      const turn1 = await runTurn(client, sessionId, 11, "write d");
      const ckpt = createCheckpoint(db, turn1, { projectRoot: root, stateDir, label: "apply-ckpt" });
      writeFileSync(join(root, "d.txt"), "v1\nexternal drift");
      client.call("rewind.apply", { sessionId, checkpointId: String(ckpt.checkpointId) }, 12);
      const err = errorOf(await client.reply());
      expect(err.code).toBe(-32005);
      expect(err.message.toLowerCase()).toContain("blocked");
      expect(readRun(db, sessionId).some((e) => e.kind === "session.rewound")).toBe(false);
      expect(readFileSync(join(root, "d.txt"), "utf8")).toContain("external drift");
    } finally {
      client.close();
      await daemon.close();
    }
  });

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
    const daemon = await startDaemon({ requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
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
