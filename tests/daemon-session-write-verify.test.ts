import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

interface Setup {
  daemon: Awaited<ReturnType<typeof startDaemon>>;
  client: RpcClient;
  root: string;
}

async function setup(factory: () => Provider): Promise<Setup> {
  const base = mkdtempSync(join(tmpdir(), "lma-sess-write-verify-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  const db = openLog(":memory:");
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  await initialize(client);
  return { daemon, client, root };
}

async function driveToEnd(client: RpcClient, turnId: string): Promise<Record<string, unknown>[]> {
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

describe("daemon session write verify", () => {
  test("read then edit completes with no verification ask", async () => {
    const { daemon, client, root } = await setup(() =>
      scripted((turn) =>
        turn === 0
          ? { proposals: [{ tool: "read_file", args: { path: "f.txt" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
          : turn === 1
            ? { proposals: [{ tool: "edit_file", args: { path: "f.txt", old_string: "file-bytes", new_string: "edited-by-test" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
            : { finalAnswer: "edited", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ),
    );
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "edit it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveToEnd(client, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(items.filter((i) => i["type"] === "ask.opened")).toEqual([]);
      expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("edited-by-test");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("write new file completes with no verification ask", async () => {
    const { daemon, client, root } = await setup(() =>
      scripted((turn) =>
        turn === 0
          ? { proposals: [{ tool: "write_file", args: { path: "new.txt", content: "hello-new" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
          : { finalAnswer: "wrote", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ),
    );
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveToEnd(client, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(items.filter((i) => i["type"] === "ask.opened")).toEqual([]);
      expect(readFileSync(join(root, "new.txt"), "utf8")).toBe("hello-new");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("externally changed file pauses on the verification ask", async () => {
    let root = "";
    const { daemon, client, root: r } = await setup(() =>
      scripted(async (turn) => {
        if (turn === 0) {
          return { proposals: [{ tool: "read_file", args: { path: "f.txt" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
        }
        if (turn === 1) {
          return { proposals: [{ tool: "write_file", args: { path: "f.txt", content: "v1-content" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
        }
        writeFileSync(join(root, "f.txt"), "tampered-externally");
        return { finalAnswer: "done", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
      }),
    );
    root = r;
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      let seenVerify: Record<string, unknown> | null = null;
      const items: Record<string, unknown>[] = [];
      for (;;) {
        const msg = await client.notif();
        if (msg.method !== "event") continue;
        const item = msg.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== turnId) continue;
        items.push(item);
        if (item["type"] === "ask.opened" && item["kind"] === "verification") {
          seenVerify = item;
          client.call(
            "approvals.respond",
            { sessionId, askId: item["askId"], argHash: item["argHash"], decision: "once" },
            5,
          );
          expect(await client.reply()).toMatchObject({ result: { accepted: true } });
        }
        if (item["type"] === "turn.ended") break;
      }
      expect(seenVerify).not.toBeNull();
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("tampered-externally");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("delete through delete_path completes with no ask", async () => {
    const { daemon, client, root } = await setup(() =>
      scripted((turn) =>
        turn === 0
          ? { proposals: [{ tool: "delete_path", args: { path: "f.txt" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
          : { finalAnswer: "deleted", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
      ),
    );
    try {
      expect(existsSync(join(root, "f.txt"))).toBe(true);
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "delete it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveToEnd(client, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(items.filter((i) => i["type"] === "ask.opened")).toEqual([]);
      expect(existsSync(join(root, "f.txt"))).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });
});
