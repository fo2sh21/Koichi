import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const base = mkdtempSync(join(tmpdir(), "lma-sess-grant-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  await initialize(client);
  const outside = join(base, "outside");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "a.txt"), "a");
  writeFileSync(join(outside, "b.txt"), "b");
  return { daemon, client, db, root, outside };
}

type Ask = { askId: string; argHash: string; grantable?: boolean };

async function driveTurn(client: RpcClient, turnId: string, onAsk: (ask: Ask) => Promise<void>): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  for (;;) {
    const msg = await client.notif();
    if (msg.method !== "event") continue;
    const item = msg.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    items.push(item);
    if (item["type"] === "ask.opened") {
      await onAsk({
        askId: item["askId"] as string,
        argHash: (item["argHash"] as string) ?? "",
        ...(typeof item["grantable"] === "boolean" ? { grantable: item["grantable"] as boolean } : {}),
      });
    }
    if (item["type"] === "turn.ended") return items;
  }
}

function read(dir: string, name: string) {
  return { proposals: [{ tool: "read_file", args: { path: join(dir, name) } }], stopReason: "continue" as const, tokensIn: 1, tokensOut: 1 };
}

function cmd(command: string) {
  return { proposals: [{ tool: "run_cmd", args: { command } }], stopReason: "continue" as const, tokensIn: 1, tokensOut: 1 };
}
const done = { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };

async function prompt(client: RpcClient, sessionId: string, text: string, id: number): Promise<string> {
  client.call("prompt", { sessionId, text }, id);
  return ((await client.reply())["result"] as { turnId: string }).turnId;
}

describe("allow for the rest of this session", () => {
  test("an amendment allowed for the session covers later turns", async () => {
    let outside = "";
    const provider = scripted((turn) => (turn === 0 ? read(outside, "a.txt") : turn === 2 ? read(outside, "b.txt") : done));
    const ctx = await setup(() => provider);
    const { daemon, client, root } = ctx;
    outside = ctx.outside;
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      let id = 10;
      const first = await prompt(client, sessionId, "check", 4);
      const firstItems = await driveTurn(client, first, async (ask) => {
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "session_grant" }, id++);
        expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      });
      expect(firstItems.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(firstItems.filter((i) => i["type"] === "ask.opened")).toHaveLength(1);
      const second = await prompt(client, sessionId, "check again", 5);
      const secondItems = await driveTurn(client, second, async (secondAsk) => {
        throw new Error(`the session grant should have covered this call: ${JSON.stringify(secondAsk)}`);
      });
      expect(secondItems.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("an always-ask call cannot be granted for the session", async () => {
    const provider = scripted((turn) => (turn === 0 ? cmd(`node -e "console.log(1)"`) : done));
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      const turnId = await prompt(client, sessionId, "run it", 4);
      let id = 10;
      await driveTurn(client, turnId, async (ask) => {
        expect(ask.grantable).toBe(false);
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "session_grant" }, id++);
        expect(await client.reply()).toHaveProperty("error");
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "deny" }, id++);
        await client.reply();
      });
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
