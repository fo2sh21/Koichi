import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import type { Provider } from "../src/providers/types.ts";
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

async function setup(factory: () => Provider) {
  const base = mkdtempSync(join(tmpdir(), "lma-table-decides-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db: openLog(":memory:"), providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  await initialize(client);
  return { daemon, client, base, root };
}

async function runTurn(client: RpcClient, sessionId: string, text: string, id: number, decision: "deny" | "once") {
  client.call("prompt", { sessionId, text }, id);
  const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
  const asks: Record<string, unknown>[] = [];
  for (;;) {
    const msg = await client.notif();
    if (msg.method !== "event") continue;
    const item = msg.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    if (item["type"] === "ask.opened") {
      asks.push(item);
      client.call("approvals.respond", { sessionId, askId: item["askId"], argHash: item["argHash"] ?? "", decision }, id + 100 + asks.length);
      await client.reply();
    }
    if (item["type"] === "turn.ended") return { asks, ended: item };
  }
}

const done = { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };
function propose(tool: string, args: Record<string, unknown>) {
  return { proposals: [{ tool, args }], stopReason: "continue" as const, tokensIn: 1, tokensOut: 1 };
}

describe("build lets the permissions table decide commands", () => {
  test("a read-only command runs in the first turn without an envelope ask", async () => {
    const provider = scripted((turn) => (turn === 0 ? propose("run_cmd", { command: "node --version" }) : done));
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      const { asks, ended } = await runTurn(client, sessionId, "check node", 4, "deny");
      expect(asks).toEqual([]);
      expect(ended).toMatchObject({ status: "succeeded" });
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("a script the table allows runs and the turn ends verified without a card", async () => {
    const provider = scripted((turn) => (turn === 0 ? propose("run_cmd", { command: "node mk.js" }) : done));
    const { daemon, client, root } = await setup(() => provider);
    writeFileSync(join(root, "mk.js"), "require('fs').writeFileSync('marker.txt', 'done')");
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      const { asks, ended } = await runTurn(client, sessionId, "run it", 4, "deny");
      expect(asks).toEqual([]);
      expect(ended).toMatchObject({ status: "succeeded" });
      expect(existsSync(join(root, "marker.txt"))).toBe(true);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("a write outside the project root is not let through when denied", async () => {
    let outside = "";
    const provider = scripted((turn) => (turn === 0 ? propose("write_file", { path: outside, content: "x" }) : done));
    const { daemon, client, base, root } = await setup(() => provider);
    outside = join(base, "outside.txt");
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      const { asks, ended } = await runTurn(client, sessionId, "write outside", 4, "deny");
      expect(asks).toHaveLength(1);
      expect(ended).toMatchObject({ status: "succeeded" });
      expect(existsSync(outside)).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("plan mode still does not run a command", async () => {
    const provider = scripted((turn) => (turn === 0 ? propose("run_cmd", { command: "node mk.js" }) : done));
    const { daemon, client, root } = await setup(() => provider);
    writeFileSync(join(root, "mk.js"), "require('fs').writeFileSync('marker.txt', 'done')");
    try {
      const sessionId = await createSession(client, 2, root, "plan");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      await runTurn(client, sessionId, "run it", 4, "deny");
      expect(existsSync(join(root, "marker.txt"))).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
