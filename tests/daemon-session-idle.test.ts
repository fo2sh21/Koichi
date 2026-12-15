import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { readDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { startDaemon } from "../src/daemon/server.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { attach, createSession, dial, initialize, type RpcClient } from "./daemon-rpc.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function hangingProvider(): Provider {
  return {
    id: "hang",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    async *send(): AsyncIterable<StreamEvent> {
      await new Promise<never>(() => {});
      yield { type: "finish", reason: "stop" };
    },
  };
}

function collectTurn(client: RpcClient, turnId: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  return (async () => {
    for (;;) {
      const n = await client.notif();
      if (n.method !== "event") continue;
      const item = n.params["item"] as Record<string, unknown>;
      if (item["turnId"] !== turnId) continue;
      items.push(item);
      if (item["type"] === "turn.ended") return items;
    }
  })();
}

describe("daemon session idle shutdown", () => {
  test("idle shutdown waits for a running turn, then fires", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-sess-idle-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "f.txt"), "file-bytes");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db: openLog(":memory:"), providerFactory: () => hangingProvider(), pollMs: 25, idleExitMs: 200 });
    try {
      const first = attach(await dial(daemon.endpoint));
      await initialize(first);
      const sessionId = await createSession(first, 2, root, "build");
      first.call("prompt", { sessionId, text: "hang" }, 3);
      const turnId = ((await first.reply())["result"] as { turnId: string }).turnId;
      first.close();
      await Bun.sleep(600);
      expect(readDaemonEndpoint(stateDir)).not.toBeNull();
      const second = attach(await dial(daemon.endpoint));
      try {
        await initialize(second);
        second.call("sessions.subscribe", { sessionId }, 2);
        await second.reply();
        second.call("turn.interrupt", { sessionId }, 3);
        expect(((await second.reply())["result"] as { sessionId: string }).sessionId).toBe(sessionId);
        const items = await collectTurn(second, turnId);
        expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "interrupted" });
      } finally {
        second.close();
      }
      await daemon.waitClosed();
      expect(readDaemonEndpoint(stateDir)).toBeNull();
    } finally {
      await daemon.close();
    }
  });
});
