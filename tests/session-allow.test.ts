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
  const base = mkdtempSync(join(tmpdir(), "lma-sess-allow-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const daemon = await startDaemon({ stateDir, db, providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  await initialize(client);
  return { daemon, client, root };
}

type Ask = { askId: string; argHash: string; kind: string; sessionAllowable?: boolean };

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
        kind: item["kind"] as string,
        ...(typeof item["sessionAllowable"] === "boolean" ? { sessionAllowable: item["sessionAllowable"] as boolean } : {}),
      });
    }
    if (item["type"] === "turn.ended") return items;
  }
}

function cmd(command: string) {
  return { proposals: [{ tool: "run_cmd", args: { command } }], stopReason: "continue" as const, tokensIn: 1, tokensOut: 1 };
}
const done = { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };

describe("allow this exact call for the session", () => {
  test("the same call in a later turn runs without asking; a different one still asks", async () => {
    const provider = scripted((turn) => (turn === 0 || turn === 2 ? cmd("node mk.js") : turn === 4 ? cmd("node other.js") : done));
    const { daemon, client, root } = await setup(() => provider);
    writeFileSync(join(root, "mk.js"), "require('fs').writeFileSync('marker.txt', 'done')");
    writeFileSync(join(root, "other.js"), "require('fs').writeFileSync('other.txt', 'done')");
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "run it" }, 4);
      const first = ((await client.reply())["result"] as { turnId: string }).turnId;
      let firstAsks = 0;
      await driveTurn(client, first, async (ask) => {
        firstAsks += 1;
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "session" }, 5);
        expect(await client.reply()).toHaveProperty("result");
      });
      expect(firstAsks).toBe(1);
      rmSync(join(root, "marker.txt"), { force: true });
      client.call("prompt", { sessionId, text: "again" }, 6);
      const second = ((await client.reply())["result"] as { turnId: string }).turnId;
      const kinds: string[] = [];
      const items = await driveTurn(client, second, async (ask) => {
        kinds.push(ask.kind);
      });
      expect(kinds).not.toContain("verification");
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(existsSync(join(root, "marker.txt"))).toBe(true);
      client.call("prompt", { sessionId, text: "other" }, 7);
      const third = ((await client.reply())["result"] as { turnId: string }).turnId;
      let asked = 0;
      await driveTurn(client, third, async (ask) => {
        asked += 1;
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "deny" }, 8);
        await client.reply();
      });
      expect(asked).toBe(1);
      expect(existsSync(join(root, "other.txt"))).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("an always-ask call cannot be allowed for the session", async () => {
    const provider = scripted((turn) => (turn === 0 ? cmd(`node -e "console.log(1)"`) : done));
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "run it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      let id = 10;
      await driveTurn(client, turnId, async (ask) => {
        expect(ask.sessionAllowable).toBe(false);
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "session" }, id++);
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
