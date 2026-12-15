import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { isPidAlive } from "../src/core/state-dir.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";
import { scripted } from "./scripted-provider.ts";
import { attach, createSession, dial, initialize, type RpcClient } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function makeDirs(prefix: string): { base: string; root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

type Item = Record<string, unknown>;

async function collectTurn(client: RpcClient, turnId: string): Promise<Item[]> {
  const items: Item[] = [];
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Item;
    if (item["turnId"] !== turnId) continue;
    items.push(item);
    if (item["type"] === "turn.ended") return items;
  }
}

async function driveToEnd(client: RpcClient, sessionId: string, turnId: string, firstId: number): Promise<Item[]> {
  const items: Item[] = [];
  let nextId = firstId;
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Item;
    if (item["turnId"] !== turnId) continue;
    items.push(item);
    if (item["type"] === "ask.opened") {
      client.call("approvals.respond", { sessionId, askId: item["askId"], argHash: item["argHash"], decision: "once" }, nextId);
      nextId += 1;
      expect(await client.reply()).toMatchObject({ result: { accepted: true } });
    }
    if (item["type"] === "turn.ended") return items;
  }
}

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

async function runSlash(client: RpcClient, sessionId: string, id: number, text: string): Promise<string> {
  client.call("prompt", { sessionId, text }, id);
  const res = (await client.reply())["result"] as Record<string, unknown>;
  expect(res["disposition"]).toBe("handled");
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Item;
    if (item["type"] !== "command.output") continue;
    return (item["text"] as string) ?? "";
  }
}

describe("m3a proof: daemon surface", () => {
  test("a detached run_cmd survives daemon exit", async () => {
    const { root, stateDir } = makeDirs("lma-m3a-detached-");
    const provider = scripted([
      {
        proposals: [
          {
            tool: "run_cmd",
            args: { command: `node -e "require('fs').writeFileSync('detached-marker.txt','up');setInterval(()=>{},1000)"`, background: "detached" },
          },
        ],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
      { finalAnswer: "detached", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    let handle = "";
    let pid = 0;
    try {
      const sessionId = await createSession(client, 2, root, "auto");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "start the watcher" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveToEnd(client, sessionId, turnId, 5);
      expect(items.filter((i) => i["type"] === "turn.ended")).toHaveLength(1);
      expect(items.at(-1)?.["type"]).toBe("turn.ended");
      let marker = "";
      for (let i = 0; i < 50 && marker !== "up"; i++) {
        await new Promise((r) => setTimeout(r, 100));
        try {
          marker = readFileSync(join(root, "detached-marker.txt"), "utf8");
        } catch {}
      }
      expect(marker).toBe("up");
      const records = JSON.parse(readFileSync(join(stateDir, "processes.json"), "utf8")) as Array<Record<string, unknown>>;
      const rec = records.find((r) => String(r["command"] ?? "").includes("detached-marker.txt"));
      expect(rec).toBeDefined();
      handle = rec?.["handle"] as string;
      pid = rec?.["pid"] as number;
      expect(isPidAlive(pid)).toBe(true);
    } finally {
      client.close();
      await daemon.close();
    }
    expect(isPidAlive(pid)).toBe(true);
    const after = JSON.parse(readFileSync(join(stateDir, "processes.json"), "utf8")) as Array<Record<string, unknown>>;
    expect(after.some((r) => r["handle"] === handle)).toBe(true);
    const stopped = (await runCmdTool.run(
      { stopHandle: handle },
      { projectRoot: root, runId: "m3a-detached-cleanup", stateDir },
    )) as unknown as { stopped: boolean };
    expect(stopped.stopped).toBe(true);
    expect(isPidAlive(pid)).toBe(false);
    db.close();
  });

  test("kill during a turn then restart recovers from the log", async () => {
    const { base, root } = makeDirs("lma-m3a-kill-");
    const stateDir1 = join(base, "state1");
    const stateDir2 = join(base, "state2");
    mkdirSync(stateDir1, { recursive: true });
    mkdirSync(stateDir2, { recursive: true });
    const dbPath = join(base, "harness.db");
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [{ tool: "run_cmd", args: { command: `node -e "setInterval(()=>{},60000)"` } }],
            stopReason: "continue",
            tokensIn: 1,
            tokensOut: 1,
          }
        : { finalAnswer: "recovered", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const factory = (): ReturnType<typeof scripted> => provider;
    const daemon1 = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir: stateDir1, dbPath, providerFactory: factory, pollMs: 25 });
    const client1 = attach(await dial(daemon1.endpoint));
    await initialize(client1);
    const sessionId = await createSession(client1, 2, root, "auto");
    client1.call("sessions.subscribe", { sessionId }, 3);
    await client1.reply();
    client1.call("prompt", { sessionId, text: "sleep please" }, 4);
    const turnId = ((await client1.reply())["result"] as { turnId: string }).turnId;
    let sawToolCall = false;
    for (;;) {
      const n = await client1.notif();
      if (n.method !== "event") continue;
      const item = n.params["item"] as Item;
      if (item["turnId"] !== turnId) continue;
      if (item["type"] === "tool_call") {
        sawToolCall = true;
        break;
      }
      if (item["type"] === "turn.ended") break;
    }
    expect(sawToolCall).toBe(true);
    client1.close();
    const db2 = openLog(dbPath);
    const daemon2 = await startRestarted({ catalog: defaultCatalog(), requireAuth: false, stateDir: stateDir2, db: db2, providerFactory: factory, pollMs: 25 });
    const client2 = attach(await dial(daemon2.endpoint));
    await initialize(client2);
    try {
      client2.call("sessions.get", { sessionId }, 2);
      expect(((await client2.reply())["result"] as { session: { sessionId: string } }).session.sessionId).toBe(sessionId);
      const status = (db2.query("SELECT status FROM runs WHERE id = ?").get(turnId) as { status: string }).status;
      expect(status).toBe("interrupted");
      const ev = db2.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'run.interrupted'").get(turnId) as { payload: string };
      expect(JSON.parse(ev.payload)).toMatchObject({ reason: "daemon_restart" });
      client2.call("sessions.subscribe", { sessionId }, 3);
      await client2.reply();
      client2.call("prompt", { sessionId, text: "hello again" }, 4);
      const turn2 = ((await client2.reply())["result"] as { turnId: string }).turnId;
      const items = await collectTurn(client2, turn2);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
    } finally {
      client2.close();
      await daemon2.close();
      db2.close();
    }
    await daemon1.close();
  });

  test("interrupt mid-tool leaves no dangling tool call", async () => {
    const { root, stateDir } = makeDirs("lma-m3a-interrupt-");
    const provider = scripted([
      {
        proposals: [{ tool: "run_cmd", args: { command: `node -e "setInterval(()=>{},30000)"` } }],
        stopReason: "continue",
        tokensIn: 1,
        tokensOut: 1,
      },
      { finalAnswer: "after", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    try {
      const sessionId = await createSession(client, 2, root, "auto");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "sleep please" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items: Item[] = [];
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Item;
        if (item["turnId"] !== turnId) continue;
        items.push(item);
        if (item["type"] === "tool_call") break;
      }
      client.call("turn.interrupt", { sessionId }, 5);
      expect(await client.reply()).toMatchObject({ result: { sessionId } });
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Item;
        if (item["turnId"] !== turnId) continue;
        items.push(item);
        if (item["type"] === "turn.ended") break;
      }
      expect(items.filter((i) => i["type"] === "turn.ended")).toHaveLength(1);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "interrupted" });
      expect(readRun(db, turnId).filter((e) => e.kind === "tool.proposed")).toHaveLength(1);
      expect(readRun(db, turnId).filter((e) => e.kind === "tool.result")).toHaveLength(0);
      expect(readRun(db, turnId).filter((e) => e.kind === "unconfirmed_effect")).toHaveLength(1);
      const status = (db.query("SELECT status FROM runs WHERE id = ?").get(turnId) as { status: string }).status;
      expect(status).toBe("interrupted");
      expect(readRun(db, turnId).some((e) => e.kind === "run.interrupted")).toBe(true);
      expect(verifyProjections(db, turnId).ok).toBe(true);
      client.call("prompt", { sessionId, text: "again" }, 6);
      const turn2 = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items2 = await collectTurn(client, turn2);
      expect(items2.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });

  test("read set survives /compact", async () => {
    const { root, stateDir } = makeDirs("lma-m3a-compact-");
    writeFileSync(join(root, "small.txt"), "s1");
    writeFileSync(join(root, "big.txt"), `B${"y".repeat(500_000)}`);
    const used = new Set<string>();
    const provider = scripted((_turn, req) => {
      const body = JSON.stringify(req.body);
      const once = (marker: string): boolean => {
        if (!body.includes(marker) || used.has(marker)) return false;
        used.add(marker);
        return true;
      };
      if (body.includes("Write a summary of the conversation")) {
        return {
          finalAnswer: ["## Goal", "g", "## Done", "d", "## Decisions", "c", "## Files touched", "f", "## Failed attempts", "n", "## Open problems", "o", "## Next", "x"].join("\n"),
          stopReason: "completed",
          tokensIn: 1,
          tokensOut: 1,
        };
      }
      if (once("read-big-marker")) {
        return { proposals: [{ tool: "read_file", args: { path: "big.txt" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
      }
      if (once("read-small-marker")) {
        return { proposals: [{ tool: "read_file", args: { path: "small.txt" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
      }
      if (once("write-small-marker")) {
        return { proposals: [{ tool: "write_file", args: { path: "small.txt", content: "s2" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
      }
      if (once("write-big-marker")) {
        return { proposals: [{ tool: "write_file", args: { path: "big.txt", content: "changed" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
      }
      return { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
    });
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    try {
      const sessionId = await createSession(client, 2, root, "auto");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: `read-big-marker ${"x".repeat(500_000)}` }, 4);
      const t1 = ((await client.reply())["result"] as { turnId: string }).turnId;
      expect((await driveToEnd(client, sessionId, t1, 5)).at(-1)).toMatchObject({ status: "succeeded" });
      client.call("prompt", { sessionId, text: "read-small-marker" }, 6);
      const t2 = ((await client.reply())["result"] as { turnId: string }).turnId;
      expect((await driveToEnd(client, sessionId, t2, 7)).at(-1)).toMatchObject({ status: "succeeded" });
      expect(await runSlash(client, sessionId, 8, "/compact")).toContain("scheduled");
      appendFileSync(join(root, "big.txt"), "EXTERNAL-CHANGE");
      client.call("prompt", { sessionId, text: "write-small-marker" }, 9);
      const t3 = ((await client.reply())["result"] as { turnId: string }).turnId;
      expect((await driveToEnd(client, sessionId, t3, 10)).at(-1)).toMatchObject({ status: "succeeded" });
      expect(readRun(db, t3).filter((e) => e.kind === "governor.compacted").length).toBeGreaterThan(0);
      expect(readFileSync(join(root, "small.txt"), "utf8")).toBe("s2");
      client.call("prompt", { sessionId, text: "write-big-marker" }, 11);
      const t4 = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items4 = await driveToEnd(client, sessionId, t4, 12);
      expect(items4.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(readRun(db, t4).filter((e) => e.kind === "tool.denied").length).toBeGreaterThan(0);
      expect(readFileSync(join(root, "big.txt"), "utf8")).not.toBe("changed");
      expect(readFileSync(join(root, "big.txt"), "utf8")).toContain("EXTERNAL-CHANGE");
    } finally {
      client.close();
      await daemon.close();
      db.close();
    }
  });
});
