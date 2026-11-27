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
  const base = mkdtempSync(join(tmpdir(), "lma-sess-ans-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(":memory:");
  const daemon = await startDaemon({ stateDir, db, providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  await initialize(client);
  return { daemon, client, db, root };
}

function runProposal(marker: string): { tool: string; args: unknown } {
  return { tool: "run_cmd", args: { command: `node -e "require('fs').writeFileSync('${marker}','done')"` } };
}

async function driveTurn(
  client: RpcClient,
  turnId: string,
  onAsk: (ask: { askId: string; argHash: string; kind: string }, n: number) => Promise<void>,
): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let n = 0;
  for (;;) {
    const msg = await client.notif();
    if (msg.method !== "event") continue;
    const item = msg.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId && (item["type"] !== "ask.resolved" || "turnId" in item)) continue;
    items.push(item);
    if (item["type"] === "ask.opened") {
      n += 1;
      await onAsk({ askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "", kind: item["kind"] as string }, n);
    }
    if (item["type"] === "turn.ended") return items;
  }
}

describe("daemon session answers", () => {
  test("denying an amendment continues the turn without running the tool", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [runProposal("marker-amend.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "ok, skipped", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "run it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(client, turnId, async (ask) => {
        expect(ask.kind).toBe("amendment");
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "deny" }, 5);
        expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      });
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(existsSync(join(root, "marker-amend.txt"))).toBe(false);
      client.call("sessions.get", { sessionId }, 6);
      expect(await client.reply()).toHaveProperty("result");
      client.call("turn.interrupt", { sessionId }, 7);
      expect(await client.reply()).toHaveProperty("error");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("ask.resolved carries the askId of the ask it answers", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [runProposal("marker-pair.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "run it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      let id = 10;
      const items = await driveTurn(client, turnId, async (ask) => {
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, ++id);
        expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      });
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      const opened = new Set(items.filter((i) => i["type"] === "ask.opened").map((i) => i["askId"]));
      const resolved = items.filter((i) => i["type"] === "ask.resolved");
      expect(resolved.length).toBeGreaterThanOrEqual(1);
      for (const r of resolved) expect(opened.has(r["askId"])).toBe(true);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});

describe("allow for the rest of this session", () => {
  test("a run-scope grant from an earlier turn covers the same call in a later turn", async () => {
    const provider = scripted((turn) =>
      turn === 0 || turn === 2
        ? { proposals: [{ tool: "run_cmd", args: { command: "node mk.js" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root } = await setup(() => provider);
    writeFileSync(join(root, "mk.js"), "require('fs').writeFileSync('marker-sess.txt', 'done')");
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "run it" }, 4);
      const first = ((await client.reply())["result"] as { turnId: string }).turnId;
      let asks = 0;
      await driveTurn(client, first, async (ask) => {
        asks += 1;
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "run" }, 5);
        await client.reply();
      });
      expect(asks).toBe(1);
      rmSync(join(root, "marker-sess.txt"), { force: true });
      client.call("prompt", { sessionId, text: "run it again" }, 6);
      const second = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(client, second, async (ask) => {
        if (ask.kind !== "verification") asks += 1;
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: ask.kind === "verification" ? "once" : "deny" }, 7);
        await client.reply();
      });
      expect(asks).toBe(1);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(existsSync(join(root, "marker-sess.txt"))).toBe(true);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
