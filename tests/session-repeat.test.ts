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
  const base = mkdtempSync(join(tmpdir(), "lma-sess-allow-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: factory, pollMs: 25 });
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

const done = { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };

function cmds(commands: string[]) {
  return { proposals: commands.map((command) => ({ tool: "run_cmd", args: { command } })), stopReason: "continue" as const, tokensIn: 1, tokensOut: 1 };
}

type Decide = (ask: Ask, respond: (decision: string) => Promise<Record<string, unknown>>) => Promise<void>;

async function runCommands(turns: string[][], decide: Decide): Promise<Record<string, unknown>[]> {
  const provider = scripted((turn) => (turn < turns.length ? cmds(turns[turn]!) : done));
  const { daemon, client, root } = await setup(() => provider);
  try {
    const sessionId = await createSession(client, 2, root, "build");
    client.call("sessions.subscribe", { sessionId }, 3);
    await client.reply();
    client.call("prompt", { sessionId, text: "run it" }, 4);
    const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
    let id = 10;
    return await driveTurn(client, turnId, (ask) =>
      decide(ask, async (decision) => {
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision }, id++);
        return (await client.reply()) as Record<string, unknown>;
      }),
    );
  } finally {
    client.close();
    await daemon.close();
  }
}

const risky = 'bash -c "echo 1"';

describe("one yes covers the same risky call for the session", () => {
  test("the exact repeat runs without another question, a different call asks again", async () => {
    const answered: string[] = [];
    let repeats = 0;
    await runCommands([[risky], [risky], ['bash -c "echo 2"']], async (ask, respond) => {
      expect(ask.sessionAllowable).toBe(true);
      if (answered.includes(ask.argHash)) {
        repeats += 1;
        return;
      }
      answered.push(ask.argHash);
      expect(await respond("session")).toHaveProperty("result");
    });
    expect(repeats).toBe(1);
    expect(answered).toHaveLength(2);
  });

  test("it cannot be widened to a grant for the session", async () => {
    let asked = 0;
    await runCommands([[risky]], async (_ask, respond) => {
      asked += 1;
      expect(await respond("session_grant")).toHaveProperty("error");
      await respond("deny");
    });
    expect(asked).toBe(1);
  });

  test("a call that destroys work or writes the policy file is never covered", async () => {
    for (const command of ["npx y && git reset --hard", "cp a.json .koichi/policy.json", "npx y && cp a.json .koichi/policy.json"]) {
      let asked = 0;
      await runCommands([[command]], async (ask, respond) => {
        asked += 1;
        expect(ask.sessionAllowable).toBe(false);
        expect(await respond("session")).toHaveProperty("error");
        await respond("deny");
      });
      expect(asked).toBe(1);
    }
  });
});
