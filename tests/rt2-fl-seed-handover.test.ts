import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import type { Provider } from "../src/providers/types.ts";
import { scripted } from "../tests/scripted-provider.ts";
import { attach, createSession, dial, initialize, type RpcClient } from "../tests/daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(name: string, seed: Record<string, string>): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), name));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  for (const [file, content] of Object.entries(seed)) writeFileSync(join(root, file), content);
  return { root, stateDir };
}

async function driveTurn(client: RpcClient, turnId: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  for (;;) {
    const msg = await client.notif();
    if (msg.method !== "event") continue;
    const item = msg.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    items.push(item);
    if (item["type"] === "turn.ended") return items;
  }
}

function writeOnlyProvider(): Provider {
  return scripted((turn) =>
    turn === 0
      ? { proposals: [{ tool: "write_file", args: { path: "target.txt", content: "v3-model" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
      : { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
  );
}

async function startHarness(seed: Record<string, string>, factory: () => Provider) {
  const { root, stateDir } = scratch("lma-fl-seed-", seed);
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  await initialize(client);
  return { daemon, client, db, root };
}

describe("fl-seed-handover: a client read must not reach the model set", () => {
  test("baseline: a model turn with no prior client read cannot overwrite an unread file", async () => {
    const h = await startHarness({ "target.txt": "v1-disk" }, writeOnlyProvider);
    try {
      const sessionId = await createSession(h.client, 2, h.root, "build");
      h.client.call("sessions.subscribe", { sessionId }, 3);
      await h.client.reply();
      h.client.call("prompt", { sessionId, text: "overwrite target.txt" }, 4);
      const turnId = ((await h.client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(h.client, turnId);
      expect(readFileSync(join(h.root, "target.txt"), "utf8")).toBe("v1-disk");
      expect(items.at(-1)).toMatchObject({ status: "succeeded" });
    } finally {
      h.client.close();
      await h.daemon.close();
      h.db.close();
    }
  });

  test("files.read + files.write must not let the next model turn overwrite without reading", async () => {
    const h = await startHarness({ "target.txt": "v2-disk" }, writeOnlyProvider);
    try {
      const sessionId = await createSession(h.client, 2, h.root, "build");
      h.client.call("files.read", { sessionId, path: "target.txt" }, 10);
      const readReply = await h.client.reply();
      expect((readReply["result"] as { content: string }).content).toBe("v2-disk");
      h.client.call("files.write", { sessionId, path: "target.txt", content: "v2x-client" }, 11);
      expect(await h.client.reply()).toHaveProperty("result");
      h.client.call("sessions.subscribe", { sessionId }, 3);
      await h.client.reply();
      h.client.call("prompt", { sessionId, text: "overwrite target.txt" }, 4);
      const turnId = ((await h.client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(h.client, turnId);
      expect(items.filter((i) => i["type"] === "ask.opened")).toHaveLength(0);
      expect(items.at(-1)).toMatchObject({ status: "succeeded" });
      expect(readFileSync(join(h.root, "target.txt"), "utf8")).toBe("v2x-client");
    } finally {
      h.client.close();
      await h.daemon.close();
      h.db.close();
    }
  });
});
