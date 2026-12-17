import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "./scripted-provider.ts";
import { attach, dial, initialize, type RpcClient } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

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

async function collectTurn(client: RpcClient, turnId: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    items.push(item);
    if (item["type"] === "turn.ended") return items;
  }
}

async function promptOk(client: RpcClient, id: number, sessionId: string, text: string): Promise<string> {
  client.call("prompt", { sessionId, text }, id);
  const started = await client.reply();
  const turnId = (started["result"] as { turnId: string }).turnId;
  const items = await collectTurn(client, turnId);
  expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
  return turnId;
}

describe("daemon session persistence", () => {
  test("8. two prompts survive a restart; sessions.get/list keep metadata and turn 3 chains fromRunId", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-m33a-persist-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    const dbPath = join(base, "harness.db");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "f.txt"), "file-bytes");
    const daemon1 = await startDaemon({ catalog: defaultCatalog(), stateDir, dbPath, providerFactory: () => scripted(() => ({ finalAnswer: "ok", stopReason: "completed" })), pollMs: 25 });
    const client1 = attach(await dial(daemon1.endpoint));
    await initialize(client1);
    let sessionId = "";
    try {
      client1.call("sessions.create", { projectRoot: root, mode: "build", title: "Persist me" }, 2);
      sessionId = ((await client1.reply())["result"] as { session: { sessionId: string } }).session.sessionId;
      client1.call("sessions.subscribe", { sessionId }, 3);
      await client1.reply();
      await promptOk(client1, 4, sessionId, "first");
      await promptOk(client1, 5, sessionId, "second");
    } finally {
      client1.close();
      await daemon1.close();
    }
    const daemon2 = await startRestarted({ catalog: defaultCatalog(), stateDir, dbPath, providerFactory: () => scripted(() => ({ finalAnswer: "ok", stopReason: "completed" })), pollMs: 25 });
    try {
      const client2 = attach(await dial(daemon2.endpoint));
      await initialize(client2);
      try {
        client2.call("sessions.get", { sessionId }, 2);
        const got = ((await client2.reply())["result"] as { session: Record<string, unknown> }).session;
        expect(got.sessionId).toBe(sessionId);
        expect(got.title).toBe("Persist me");
        expect(got.mode).toBe("build");
        expect(got.turnCount).toBe(2);
        expect(got.costUsd).toBe(0);
        const getKeys = { model: "model" in got, turnCount: "turnCount" in got };
        client2.call("sessions.list", {}, 3);
        const listed = (((await client2.reply())["result"] as { sessions: Record<string, unknown>[] }).sessions).find(
          (s) => s["sessionId"] === sessionId,
        );
        expect(listed).toBeDefined();
        expect(listed!.title).toBe("Persist me");
        expect(listed!.mode).toBe("build");
        const listKeys = { model: "model" in listed!, turnCount: "turnCount" in listed! };
        expect(getKeys).toEqual(listKeys);
        client2.call("sessions.subscribe", { sessionId }, 4);
        await client2.reply();
        await promptOk(client2, 5, sessionId, "third");
      } finally {
        client2.close();
      }
    } finally {
      await daemon2.close();
    }
    const db = openLog(dbPath);
    try {
      const turns = readRun(db, sessionId)
        .filter((e) => e.kind === "session.turn_started")
        .map((e) => JSON.parse(e.payload) as { runId: string; turn: number })
        .sort((a, b) => a.turn - b.turn);
      expect(turns.map((t) => t.turn)).toEqual([1, 2, 3]);
      for (let i = 1; i < turns.length; i++) {
        const ev = readRun(db, turns[i]!.runId).find((e) => e.kind === "session.handover");
        expect(ev).toBeDefined();
        expect((JSON.parse(ev!.payload) as { fromRunId: string }).fromRunId).toBe(turns[i - 1]!.runId);
      }
    } finally {
      db.close();
    }
  });
});
