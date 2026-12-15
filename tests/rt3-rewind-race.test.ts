import { defaultCatalog } from "../src/tools/catalog.ts";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { scripted } from "../tests/scripted-provider.ts";
import { attach, createSession, dial, initialize } from "../tests/daemon-rpc.ts";

type Item = Record<string, unknown>;

async function driveToEnd(client: ReturnType<typeof attach>, sessionId: string, turnId: string, firstId: number): Promise<Item[]> {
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

async function waitFor(cond: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

// Covers the m3 lane rule that rewind needs a quiescent turn: the slash path
// refuses while a turn exists, so the RPC path must too.
describe("st3 rewind needs a quiescent turn", () => {
  test("rewind.apply during a live tool call is refused", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-st3-rewind-"));
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const seen = new Set<string>();
    const provider = scripted((_turn, req) => {
      const body = JSON.stringify(req.body);
      const once = (marker: string): boolean => {
        if (!body.includes(marker) || seen.has(marker)) return false;
        seen.add(marker);
        return true;
      };
      if (once("write marker")) {
        return {
          proposals: [{ tool: "write_file", args: { path: "v.txt", content: "v1" } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        };
      }
      if (once("sleep please")) {
        return {
          proposals: [{ tool: "run_cmd", args: { command: `node -e "setInterval(()=>{},30000)"` } }],
          stopReason: "continue",
          tokensIn: 1,
          tokensOut: 1,
        };
      }
      return { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
    });
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), requireAuth: false, stateDir, db, providerFactory: () => provider, pollMs: 10 });
    const client = attach(await dial(daemon.endpoint));
    try {
      await initialize(client);
      const sessionId = await createSession(client, 2, root, "auto");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write marker" }, 4);
      const turn1 = ((await client.reply())["result"] as { turnId: string }).turnId;
      expect((await driveToEnd(client, sessionId, turn1, 5)).at(-1)).toMatchObject({ status: "succeeded" });
      expect(readFileSync(join(root, "v.txt"), "utf8")).toBe("v1");
      client.call("rewind.list", { sessionId }, 6);
      const listed = (await client.reply())["result"] as { checkpoints: { checkpointId: string }[] };
      expect(listed.checkpoints.length).toBeGreaterThan(0);
      const checkpointId = listed.checkpoints[listed.checkpoints.length - 1].checkpointId;
      client.call("prompt", { sessionId, text: "sleep please" }, 7);
      const turn2 = ((await client.reply())["result"] as { turnId: string }).turnId;
      await waitFor(
        () => (db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'tool.approved'").all(turn2) as unknown[]).length > 0,
        "second-turn tool.approved",
      );
      // The turn is live: a tool is approved and executing right now.
      client.call("rewind.apply", { sessionId, checkpointId }, 8);
      const reply = await client.reply();
      console.log("rewind reply during live turn:", JSON.stringify(reply));
      const sessKinds = (db.query("SELECT kind FROM events WHERE run_id = ?").all(sessionId) as { kind: string }[]).map((r) => r.kind);
      expect(sessKinds).not.toContain("session.rewound");
      // SAFE: refused because a turn is running (same rule the slash path enforces).
      expect(reply).toMatchObject({ error: { message: expect.stringContaining("turn is running") } });
      client.call("turn.interrupt", { sessionId }, 9);
      expect(await client.reply()).toMatchObject({ result: { sessionId } });
    } finally {
      client.close();
      await daemon.close();
      db.close();
      for (let i = 0; i < 20; i++) {
        try {
          rmSync(base, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }
  });
});
