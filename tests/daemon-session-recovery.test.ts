import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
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

interface Paths {
  base: string;
  root: string;
  stateDir: string;
  dbPath: string;
}

function paths(prefix: string): Paths {
  const base = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  return { base, root, stateDir, dbPath: join(base, "harness.db") };
}

async function startRestarted(
  opts: Parameters<typeof startDaemon>[0],
): Promise<Awaited<ReturnType<typeof startDaemon>>> {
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

async function openAsk(client: RpcClient, turnId: string): Promise<{ askId: string; argHash: string }> {
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    if (item["type"] === "ask.opened") {
      return { askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "" };
    }
    if (item["type"] === "turn.ended") throw new Error("turn ended before any ask opened");
  }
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

describe("daemon session recovery", () => {
  test("paused ask restores waiting across restart, then answers and completes", async () => {
    const p = paths("lma-sess-rec-");
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [{ tool: "run_cmd", args: { command: `powershell -NoProfile -c "Set-Content -LiteralPath 'marker-rec.txt' -Value done -NoNewline"` } }],
            stopReason: "continue",
          }
        : { finalAnswer: "all done", stopReason: "completed" },
    );
    const factory = () => provider;
    const daemon1 = await startDaemon({ catalog: defaultCatalog(), stateDir: p.stateDir, dbPath: p.dbPath, providerFactory: factory, pollMs: 25 });
    const client1 = attach(await dial(daemon1.endpoint));
    await initialize(client1);
    let sessionId = "";
    let ask: { askId: string; argHash: string };
    let turnId = "";
    try {
      sessionId = await createSession(client1, 2, p.root, "build");
      client1.call("sessions.subscribe", { sessionId }, 3);
      await client1.reply();
      client1.call("prompt", { sessionId, text: "write it" }, 4);
      turnId = ((await client1.reply())["result"] as { turnId: string }).turnId;
      ask = await openAsk(client1, turnId);
      expect(ask.askId).toMatch(/^p\d+$/);
    } finally {
      client1.close();
      await daemon1.close();
    }

    const daemon2 = await startRestarted({ catalog: defaultCatalog(), stateDir: p.stateDir, dbPath: p.dbPath, providerFactory: factory, pollMs: 25 });
    try {
      const client2 = attach(await dial(daemon2.endpoint));
      await initialize(client2);
      try {
        client2.call("sessions.get", { sessionId }, 2);
        const got = (await client2.reply())["result"] as {
          session: { sessionId: string };
        };
        expect(got.session.sessionId).toBe(sessionId);
        client2.call("sessions.subscribe", { sessionId }, 3);
        await client2.reply();
        client2.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 4);
        expect(await client2.reply()).toMatchObject({ result: { accepted: true } });
        const items = await collectTurn(client2, turnId);
        expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
        expect(readFileSync(join(p.root, "marker-rec.txt"), "utf8")).toBe("done");
      } finally {
        client2.close();
      }
    } finally {
      await daemon2.close();
    }
  });

  test("orphaned running row ends interrupted with daemon_restart and the session stays usable", async () => {
    const p = paths("lma-sess-orph-");
    const provider = scripted([{ finalAnswer: "fine", stopReason: "completed" }]);
    const db = openLog(p.dbPath);
    const daemon1 = await startDaemon({ catalog: defaultCatalog(), stateDir: p.stateDir, db, providerFactory: () => provider, pollMs: 25 });
    const client1 = attach(await dial(daemon1.endpoint));
    await initialize(client1);
    let sessionId = "";
    try {
      sessionId = await createSession(client1, 2, p.root, "build");
    } finally {
      client1.close();
      await daemon1.close();
    }
    const orphanId = `${sessionId}-t50`;
    startRun(db, orphanId);
    setRunStatus(db, orphanId, "approved", "kernel");
    setRunStatus(db, orphanId, "running", "kernel");
    appendEvent(db, sessionId, "session.turn_started", { runId: orphanId, turn: 50 }, { actor: "kernel" });
    db.close();

    const db2 = openLog(p.dbPath);
    const daemon2 = await startRestarted({ catalog: defaultCatalog(), stateDir: p.stateDir, db: db2, providerFactory: () => provider, pollMs: 25 });
    try {
      const client2 = attach(await dial(daemon2.endpoint));
      await initialize(client2);
      try {
        const status = (db2.query("SELECT status FROM runs WHERE id = ?").get(orphanId) as { status: string }).status;
        expect(status).toBe("interrupted");
        const ev = db2
          .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'run.interrupted'")
          .get(orphanId) as { payload: string };
        expect(JSON.parse(ev.payload)).toMatchObject({ reason: "daemon_restart" });
        client2.call("prompt", { sessionId, text: "hello again" }, 3);
        const turnId = ((await client2.reply())["result"] as { turnId: string }).turnId;
        expect(turnId).toBe(`${sessionId}-t51`);
        client2.call("sessions.subscribe", { sessionId }, 4);
        await client2.reply();
        const items = await collectTurn(client2, turnId);
        expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      } finally {
        client2.close();
      }
    } finally {
      await daemon2.close();
      db2.close();
    }
  });
});
