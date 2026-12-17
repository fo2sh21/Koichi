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
  db: ReturnType<typeof openLog>;
  root: string;
}

async function setup(factory: () => Provider): Promise<Setup> {
  const base = mkdtempSync(join(tmpdir(), "lma-sess-appr-"));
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
  return { daemon, client, db, root };
}

async function openAsk(client: RpcClient, sessionId: string, turnId: string): Promise<{ askId: string; argHash: string }> {
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId) continue;
    if (item["type"] === "ask.opened") {
      return { askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "" };
    }
    if (item["type"] === "turn.ended") throw new Error(`turn ended before any ask opened: ${JSON.stringify(item)}`);
  }
}

async function collectTurn(client: RpcClient, turnId: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  for (;;) {
    const n = await client.notif();
    if (n.method !== "event") continue;
    const item = n.params["item"] as Record<string, unknown>;
    if (item["turnId"] !== turnId && (item["type"] !== "ask.resolved" || "turnId" in item)) continue;
    items.push(item);
    if (item["type"] === "turn.ended") return items;
  }
}

function runProposal(marker: string): { tool: string; args: unknown } {
  return { tool: "run_cmd", args: { command: `powershell -NoProfile -c "Set-Content -LiteralPath '${marker}' -Value done -NoNewline"` } };
}

async function driveTurn(
  client: RpcClient,
  turnId: string,
  onAsk: (ask: { askId: string; argHash: string }, n: number) => Promise<void>,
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
      await onAsk({ askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "" }, n);
    }
    if (item["type"] === "turn.ended") return items;
  }
}

function answer(
  client: RpcClient,
  sessionId: string,
  ask: { askId: string; argHash: string },
  decision: "once" | "run" | "deny",
  id: number,
): void {
  client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision }, id);
}

describe("daemon session approvals", () => {
  test("once resumes the same run; stale hash rejected, second answer already_answered", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [runProposal("marker-once.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "all done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(client, turnId, async (ask) => {
        expect(ask.askId).toMatch(/^p\d+$/);
        expect(ask.argHash).toMatch(/^[0-9a-f]{64}$/);
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: "0".repeat(64), decision: "once" }, 5);
        expect(await client.reply()).toMatchObject({ result: { accepted: false, outcome: "stale" } });
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 6);
        expect(await client.reply()).toMatchObject({ result: { accepted: true } });
        client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 7);
        expect(await client.reply()).toMatchObject({ result: { accepted: false, outcome: "already_answered" } });
      });
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(items.filter((i) => i["type"] === "ask.opened")).toHaveLength(1);
      expect(readFileSync(join(root, "marker-once.txt"), "utf8")).toBe("done");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("deny records the denial and the run continues", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [runProposal("marker-deny-1.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : turn === 1
          ? { proposals: [runProposal("marker-deny-2.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
          : { finalAnswer: "skipped it", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(client, turnId, async (ask, n) => {
        if (n === 1) {
          answer(client, sessionId, ask, "once", 5);
          expect(await client.reply()).toMatchObject({ result: { accepted: true } });
        } else {
          client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "deny", reason: "not now" }, 6);
          expect(await client.reply()).toMatchObject({ result: { accepted: true } });
        }
      });
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(items.filter((i) => i["type"] === "ask.opened")).toHaveLength(2);
      const denied = items.filter((i) => i["type"] === "ask.resolved" && i["decision"] === "denied");
      expect(denied.length).toBeGreaterThanOrEqual(1);
      expect(readFileSync(join(root, "marker-deny-1.txt"), "utf8")).toBe("done");
      expect(existsSync(join(root, "marker-deny-2.txt"))).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("run decision records a run grant", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [runProposal("marker-1.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : turn === 1
          ? { proposals: [runProposal("marker-2.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
          : turn === 2
            ? { proposals: [runProposal("marker-3.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
            : { finalAnswer: "all written", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, db, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write all" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(client, turnId, async (ask, n) => {
        expect(ask.askId).toMatch(/^p\d+$/);
        expect(ask.argHash).toMatch(/^[0-9a-f]{64}$/);
        if (n === 1) {
          answer(client, sessionId, ask, "once", 5);
          expect(await client.reply()).toMatchObject({ result: { accepted: true } });
        } else {
          answer(client, sessionId, ask, "run", 6 + n);
          expect(await client.reply()).toMatchObject({ result: { accepted: true } });
        }
      });
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(items.filter((i) => i["type"] === "ask.opened")).toHaveLength(3);
      const grants = db
        .query(`SELECT payload FROM events WHERE run_id = ? AND kind = 'grant.recorded'`)
        .all(turnId) as { payload: string }[];
      expect(grants.length).toBeGreaterThanOrEqual(1);
      expect(grants.map((g) => (JSON.parse(g.payload) as { scope?: string }).scope)).toContain("run");
      expect(readFileSync(join(root, "marker-1.txt"), "utf8")).toBe("done");
      expect(readFileSync(join(root, "marker-2.txt"), "utf8")).toBe("done");
      expect(readFileSync(join(root, "marker-3.txt"), "utf8")).toBe("done");
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("ask_user answered over the protocol resumes to success", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? {
            proposals: [{ tool: "ask_user", args: { question: "Which option?", options: ["A", "B"] } }],
            stopReason: "continue",
            tokensIn: 1,
            tokensOut: 1,
          }
        : { finalAnswer: "picked!", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "decide" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      const items = await driveTurn(client, turnId, async (ask, n) => {
        expect(n).toBe(1);
        expect(ask.askId).toMatch(/^p\d+$/);
        client.call("askUser.respond", { sessionId, askId: ask.askId, answer: "B" }, 5);
        expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      });
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(items.filter((i) => i["type"] === "ask.opened")).toHaveLength(1);
      const resolved = items.filter((i) => i["type"] === "ask.resolved");
      expect(resolved).toHaveLength(1);
      expect(resolved[0]).toMatchObject({ decision: "answered" });
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("interrupt while waiting on an ask ends the turn interrupted", async () => {
    const provider = scripted([
      { proposals: [runProposal("marker-never.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 },
      { finalAnswer: "unused", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    ]);
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("sessions.subscribe", { sessionId }, 3);
      await client.reply();
      client.call("prompt", { sessionId, text: "write it" }, 4);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      await openAsk(client, sessionId, turnId);
      client.call("turn.interrupt", { sessionId }, 5);
      expect(((await client.reply())["result"] as { sessionId: string }).sessionId).toBe(sessionId);
      const items = await collectTurn(client, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "interrupted" });
      client.call("prompt", { sessionId, text: "again" }, 6);
      const restarted = ((await client.reply())["result"] as { turnId: string }).turnId;
      expect(restarted).toBe(`${sessionId}-t2`);
      const retry = await collectTurn(client, restarted);
      expect(retry.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(existsSync(join(root, "marker-never.txt"))).toBe(false);
    } finally {
      client.close();
      await daemon.close();
    }
  });

  test("an ask waits with no subscriber; a later subscriber replays and answers", async () => {
    const provider = scripted((turn) =>
      turn === 0
        ? { proposals: [runProposal("marker-late.txt")], stopReason: "continue", tokensIn: 1, tokensOut: 1 }
        : { finalAnswer: "late done", stopReason: "completed", tokensIn: 1, tokensOut: 1 },
    );
    const { daemon, client, root } = await setup(() => provider);
    try {
      const sessionId = await createSession(client, 2, root, "build");
      client.call("prompt", { sessionId, text: "write it" }, 3);
      const turnId = ((await client.reply())["result"] as { turnId: string }).turnId;
      await Bun.sleep(2000);
      client.call("sessions.subscribe", { sessionId, fromCursor: 0 }, 4);
      await client.reply();
      let ask: { askId: string; argHash: string } | null = null;
      for (;;) {
        const n = await client.notif();
        if (n.method !== "event") continue;
        const item = n.params["item"] as Record<string, unknown>;
        if (item["turnId"] !== turnId) continue;
        if (item["type"] === "ask.opened") {
          ask = { askId: item["askId"] as string, argHash: (item["argHash"] as string) ?? "" };
          break;
        }
        if (item["type"] === "turn.ended") throw new Error("turn ended while waiting for replayed ask");
      }
      client.call("approvals.respond", { sessionId, askId: ask.askId, argHash: ask.argHash, decision: "once" }, 5);
      expect(await client.reply()).toMatchObject({ result: { accepted: true } });
      const items = await collectTurn(client, turnId);
      expect(items.at(-1)).toMatchObject({ type: "turn.ended", status: "succeeded" });
      expect(readFileSync(join(root, "marker-late.txt"), "utf8")).toBe("done");
    } finally {
      client.close();
      await daemon.close();
    }
  });
});

describe("daemon-session-answers", () => {
  async function setup(factory: () => Provider) {
    const base = mkdtempSync(join(tmpdir(), "lma-sess-ans-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir, db, providerFactory: factory, pollMs: 25 });
    const client = attach(await dial(daemon.endpoint));
    await initialize(client);
    return { daemon, client, db, root };
  }

  function runProposal(marker: string): { tool: string; args: unknown } {
    return { tool: "run_cmd", args: { command: `powershell -NoProfile -c "Set-Content -LiteralPath '${marker}' -Value done -NoNewline"` } };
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
