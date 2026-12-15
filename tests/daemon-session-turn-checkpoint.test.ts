import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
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
  const base = mkdtempSync(join(tmpdir(), "lma-turnckpt-"));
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
  return { daemon, client, root, stateDir, db: db as unknown as Database, provider, sessionId };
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
  expect(res["disposition"]).toBe("handled");
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["type"] !== "command.output") continue;
    return (item["text"] as string) ?? "";
  }
}

interface ListedCheckpoint {
  checkpointId: string;
  turnId: string;
  at: string;
  label?: string;
}

async function listRewind(client: Client, sessionId: string, id: number): Promise<ListedCheckpoint[]> {
  client.call("rewind.list", { sessionId }, id);
  const res = resultOf(await client.reply()) as { checkpoints: ListedCheckpoint[] };
  return res.checkpoints;
}

describe("daemon session turn checkpoints", () => {
  test("turn starts list newest-first; rewind to each restores that turn onward and cuts handover", async () => {
    const { daemon, client, root, db, provider, sessionId } = await setup(
      [
        {
          proposals: [{ tool: "write_file", args: { path: "a.txt", content: "v1" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "alpha-marker", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        {
          proposals: [{ tool: "write_file", args: { path: "b.txt", content: "v2" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        },
        { finalAnswer: "beta-marker", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
        { finalAnswer: "gamma-done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ] as Parameters<typeof scripted>[0],
      "auto",
    );
    try {
      const turn1 = await runTurn(client, sessionId, 11, "write a");
      const turn2 = await runTurn(client, sessionId, 12, "write b");
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v1");
      expect(readFileSync(join(root, "b.txt"), "utf8")).toBe("v2");

      const listed = await listRewind(client, sessionId, 13);
      const starts = listed.filter((c) => c.label === "turn 1 start" || c.label === "turn 2 start");
      expect(starts.map((c) => c.label)).toEqual(["turn 2 start", "turn 1 start"]);
      expect(starts[0].turnId).toBe(turn2);
      expect(starts[1].turnId).toBe(turn1);
      const ids = listed.map((c) => Number(c.checkpointId));
      expect(ids).toEqual([...ids].sort((a, b) => b - a));

      const turn2Start = starts[0].checkpointId;
      const out2 = await runSlash(client, sessionId, 14, `/rewind ${turn2Start}`);
      expect(out2).toContain(`Rewound to checkpoint ${turn2Start}`);
      expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("v1");
      expect(existsSync(join(root, "b.txt"))).toBe(false);

      const turn1Start = starts[1].checkpointId;
      const out1 = await runSlash(client, sessionId, 15, `/rewind ${turn1Start}`);
      expect(out1).toContain(`Rewound to checkpoint ${turn1Start}`);
      expect(existsSync(join(root, "a.txt"))).toBe(false);
      expect(existsSync(join(root, "b.txt"))).toBe(false);

      const turn3 = await runTurn(client, sessionId, 16, "third");
      const handover = readRun(db, turn3).find((e) => e.kind === "session.handover");
      expect(handover).toBeDefined();
      const hp = JSON.parse(handover!.payload) as { fromRunId: string };
      expect(hp.fromRunId).toBe(turn1);
      const body = JSON.stringify(provider.requests[provider.requests.length - 1]?.body ?? {});
      expect(body).not.toContain("alpha-marker");
      expect(body).not.toContain("beta-marker");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("runGraph without turnCheckpoint creates no PRE_TURN checkpoint", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-turnckpt-plain-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    const target = join(root, "out.txt");
    const dbPlain = openLog(":memory:");
    const plain = await runGraph(
      dbPlain,
      "plain",
      buildDirectGraph({ id: "t", version: "1.0.0", tool: "write_file", args: { path: target, content: "ok" } }),
      { mode: "build", projectRoot: root, stateDir },
    );
    expect(plain.status).toBe("succeeded");
    const none = dbPlain
      .query("SELECT COUNT(*) AS n FROM checkpoints WHERE label = 'PRE_TURN'")
      .get() as { n: number };
    expect(none.n).toBe(0);
    dbPlain.close();

    const dbOpt = openLog(":memory:");
    const target2 = join(root, "out2.txt");
    const opted = await runGraph(
      dbOpt,
      "opted",
      buildDirectGraph({ id: "t", version: "1.0.0", tool: "write_file", args: { path: target2, content: "ok" } }),
      { mode: "build", projectRoot: root, stateDir, turnCheckpoint: true },
    );
    expect(opted.status).toBe("succeeded");
    const one = dbOpt
      .query("SELECT COUNT(*) AS n FROM checkpoints WHERE run_id = 'opted' AND label = 'PRE_TURN'")
      .get() as { n: number };
    expect(one.n).toBe(1);
    dbOpt.close();
  });
});

describe("daemon-session-rewind", () => {
  function errorOf(msg: Record<string, unknown>): { code: number; message: string } {
    return msg["error"] as { code: number; message: string };
  }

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
      const ckpt = createCheckpoint(db, turn1, { registry: defaultRegistry(), projectRoot: root, stateDir, label: "t1-ckpt" });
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
      const ckpt = createCheckpoint(db, turn1, { registry: defaultRegistry(), projectRoot: root, stateDir, label: "t1-ckpt" });
      const turn2 = await runTurn(client, sessionId, 12, "write b");
      createCheckpoint(db, turn2, { registry: defaultRegistry(), projectRoot: root, stateDir, label: "t2-late" });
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
      const ckpt = createCheckpoint(db, turn1, { registry: defaultRegistry(), projectRoot: root, stateDir, label: "apply-ckpt" });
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
});
