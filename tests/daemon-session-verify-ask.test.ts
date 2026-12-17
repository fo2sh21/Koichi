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
  const base = mkdtempSync(join(tmpdir(), "lma-sess-verify-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  const db = openLog(":memory:");
  tamperRoot = root;
  const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: factory, pollMs: 25 });
  const client = attach(await dial(daemon.endpoint));
  await initialize(client);
  return { daemon, client, root };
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

function editProposal(): { tool: string; args: unknown } {
  return { tool: "edit_file", args: { path: "f.txt", old_string: "file-bytes", new_string: "edited-by-test" } };
}

let tamperRoot = "";

function editProvider(): Provider {
  return scripted((turn) => {
    if (turn === 0) {
      return { proposals: [{ tool: "read_file", args: { path: "f.txt" } }], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
    }
    if (turn === 1) return { proposals: [editProposal()], stopReason: "continue", tokensIn: 1, tokensOut: 1 };
    writeFileSync(join(tamperRoot, "f.txt"), "tampered-after-edit");
    return { finalAnswer: "edited", stopReason: "completed", tokensIn: 1, tokensOut: 1 };
  });
}

interface Ask {
  askId: string;
  argHash: string;
  kind: string;
  title?: string;
}

async function driveTurn(
  client: RpcClient,
  turnId: string,
  onAsk: (ask: Ask, n: number) => Promise<void>,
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
      await onAsk(
        { askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "", kind: item["kind"] as string, title: (item["title"] as string) ?? "" },
        n,
      );
    }
    if (item["type"] === "turn.ended") return items;
  }
}

describe("daemon session verify ask", () => {
  test("edit_file pauses for verification; once on the verification ask completes the turn", async () => {
    const { daemon, client, root } = await setup(editProvider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "edit it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(client, turnId, async (ask, n) => {
        expect(n).toBe(1);
        expect(ask.kind).toBe("verification");
        expect(ask.askId).toMatch(/^e\d+$/);
        expect(ask.argHash).toMatch(/^[0-9a-f]{64}$/);
        expect(ask.title).toContain("unverified");
        client.call(
          "approvals.respond",
          { sessionId, askId: ask.askId, argHash: "0".repeat(64), decision: "once" },
          5,
        );
        expect(await client.reply()).toMatchObject({ result: { accepted: false, outcome: "stale" } });
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 6);
        expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      });
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      const opened = items.filter((i) => i["type"] === "ask.opened");
      expect(opened.map((i) => i["kind"])).toEqual(["verification"]);
      const resolved = items.filter((i) => i["type"] === "ask.resolved" && i["decision"] === "approved");
      expect(resolved.map((i) => i["askId"]).sort()).toEqual(opened.map((i) => i["askId"]).sort());
      expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("tampered-after-edit");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("deny on the verification ask fails the turn; a wrong askId is stale", async () => {
    const { daemon, client, root } = await setup(editProvider);
    try {
      expect(existsSync(join(root, "f.txt"))).toBe(true);
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "edit it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(client, turnId, async (ask, n) => {
        expect(n).toBe(1);
        expect(ask.kind).toBe("verification");
        client.call(
          "approvals.respond",
          { sessionId, askId: "e999999", argHash: ask.argHash, decision: "deny" },
          5,
        );
        expect(await client.reply()).toMatchObject({ result: { accepted: false, outcome: "stale" } });
        client.call(
          "approvals.respond",
          { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "deny" },
          6,
        );
        expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      });
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "failed" });
      expect(items.filter((i) => i["type"] === "ask.opened").map((i) => i["kind"])).toEqual(["verification"]);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("a verification pause survives daemon restart and can still be answered", async () => {
    const base = mkdtempSync(join(tmpdir(), "lma-sess-verify-restart-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    const dbPath = join(base, "harness.db");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(root, "f.txt"), "file-bytes");
    tamperRoot = root;
    const daemon1 = await startDaemon({ catalog: defaultCatalog(), stateDir, dbPath, providerFactory: editProvider, pollMs: 25 });
    const client1 = attach(await dial(daemon1.endpoint));
    let sessionId = "";
    let turnId = "";
    let verifyAsk: Ask | null = null;
    try {
      await initialize(client1);
      sessionId = await createSession(client1, 2, root, "build");
      client1.call("sessions.subscribe", { sessionId }, 3);
      await client1.reply();
      client1.call("prompt", { sessionId, text: "edit it" }, 4);
      turnId = ((await client1.reply())["result"] as { turnId: string }).turnId;
      let n = 0;
      for (;;) {
        const msg = await client1.notif();
        if (msg.method !== "event") continue;
        const item = msg.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== turnId) continue;
        if (item["type"] !== "ask.opened") continue;
        n += 1;
        expect(n).toBe(1);
        verifyAsk = {
          askId: item["askId"] as string,
          argHash: (item["argHash"] as string) ?? "",
          kind: item["kind"] as string,
        };
        break;
      }
      expect(verifyAsk).not.toBeNull();
      expect(verifyAsk!.kind).toBe("verification");
    } finally {
      client1.close();
      await daemon1.close();
    }
    const daemon2 = await startRestarted({ catalog: defaultCatalog(), stateDir, dbPath, providerFactory: editProvider, pollMs: 25 });
    const client2 = attach(await dial(daemon2.endpoint));
    try {
      await initialize(client2);
      client2.call("sessions.subscribe", { sessionId, fromCursor: 0 }, 3);
      await client2.reply();
      let replayed: Ask | null = null;
      for (;;) {
        const msg = await client2.notif();
        if (msg.method !== "event") continue;
        const item = msg.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== turnId) continue;
        if (item["type"] === "ask.opened" && item["kind"] === "verification") {
          replayed = { askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "", kind: "verification" };
          break;
        }
        if (item["type"] === "turn.ended") throw new Error("turn ended before the verification ask replayed");
      }
      expect(replayed!.askId).toBe(verifyAsk!.askId);
      expect(replayed!.argHash).toBe(verifyAsk!.argHash);
      client2.call(
        "approvals.respond",
        { sessionId, askId: replayed!.askId, argHash: replayed!.argHash, decision: "once" },
        4,
      );
      expect(await client2.reply()).toMatchObject({ result: { accepted: true } });
      const items = await driveTurn(client2, turnId, async () => {});
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(readFileSync(join(root, "f.txt"), "utf8")).toBe("tampered-after-edit");
    } finally {
      client2.close();
      await daemon2.close();
    }
  });
});
