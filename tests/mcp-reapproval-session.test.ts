import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { mcpOutsideItemsForState } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

setDefaultTimeout(40_000);

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const INFO = { name: "test", version: "0", kind: "human" } as const;
const HUMAN_ADMIN = { clientId: "owner", name: "owner", kind: "human" as const, scopes: ["admin"] };
const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isAlive(pid);
}

function extractPid(text: string): number {
  const m = /"pid"\s*:\s*(\d+)/.exec(text) ?? /\\"pid\\"\s*:\s*(\d+)/.exec(text);
  return m ? Number(m[1]) : 0;
}

function searchAllProvider(servers: string[]): Provider {
  let step = 0;
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      if (req.toolNames.length === 0) {
        async function* check(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: JSON.stringify({ tools: [] }) };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return check();
      }
      const cur = step++;
      async function* stream(): AsyncIterable<StreamEvent> {
        if (cur < servers.length) {
          yield { type: "tool_call", index: 0, id: `tc-search-${cur}`, name: "mcp_search", args: { server: servers[cur] } };
          yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
        yield { type: "finish", reason: "stop" };
      }
      return stream();
    },
  };
}

function searchThenCallProvider(server: string, tool: string, args: Record<string, unknown>): Provider {
  let step = 0;
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      if (req.toolNames.length === 0) {
        async function* check(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: JSON.stringify({ tools: [] }) };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return check();
      }
      const messages = (req.body.messages ?? []) as Array<{ role?: string; content?: string }>;
      const cur = step++;
      async function* stream(): AsyncIterable<StreamEvent> {
        if (cur === 0) {
          yield { type: "tool_call", index: 0, id: "tc-search", name: "mcp_search", args: { server } };
          yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        if (cur === 1) {
          yield { type: "tool_call", index: 0, id: "tc-call", name: "mcp_call", args: { tool, arguments: args } };
          yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        const last = messages.filter((m) => m.role === "tool").at(-1)?.content ?? "";
        yield { type: "text", delta: last };
        yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
        yield { type: "finish", reason: "stop" };
      }
      return stream();
    },
  };
}

async function waitForEvent(
  feed: AsyncIterator<{ method: string; params: unknown }>,
  sessionId: string,
  pred: (item: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { value, done } = await feed.next();
    if (done) throw new Error("event stream ended early");
    if (value.method !== "event") continue;
    const p = value.params as { sessionId?: string; item?: Record<string, unknown> };
    if (p.sessionId === sessionId && p.item && pred(p.item)) return p.item;
  }
  throw new Error("timed out waiting for event");
}

function latestToolResult(db: ReturnType<typeof openLog>, tool: string): string {
  const rows = db
    .query("SELECT payload FROM events WHERE kind = 'tool.result' AND json_extract(payload, '$.tool') = ? ORDER BY id DESC LIMIT 1")
    .all(tool) as Array<{ payload: string }>;
  return rows[0]?.payload ?? "";
}

async function callTool(
  daemon: Awaited<ReturnType<typeof startDaemon>>,
  sessionId: string,
  projectRoot: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const rec = daemon.sessions.get(sessionId)!;
  const def = rec.mcp!.lookup(tool)!;
  try {
    const out = await def.run(args, {
      projectRoot,
      runId: "direct-call",
      sessionId,
      mcp: rec.mcp,
      mcpCall: { sessionId, projectRoot, mayStart: true, acceptClean: false },
    });
    return { ok: true, text: String(out) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("approving a changed server definition keeps other running servers", () => {
  test("the first server keeps its process and finishes a call in progress; the second starts with its new definition", async () => {
    const root = tempDir("mcp-reapprove-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userConfig = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userConfig;

    const alphaTools = join(root, "alpha-tools.json");
    const betaOldTools = join(root, "beta-old-tools.json");
    const betaNewTools = join(root, "beta-new-tools.json");
    writeJson(alphaTools, [{
      name: "echo",
      description: "Echo text slowly.",
      inputSchema: { type: "object", properties: { text: { type: "string" }, delayMs: { type: "number" } }, required: ["text"] },
    }]);
    writeJson(betaOldTools, [{ name: "old_tool", description: "Old tool.", inputSchema: { type: "object", properties: { text: { type: "string" } } } }]);
    writeJson(betaNewTools, [{ name: "fresh", description: "Fresh tool.", inputSchema: { type: "object", properties: { text: { type: "string" } } } }]);

    const writeConfig = (betaTools: string) => {
      writeJson(userConfig, {
        mcp: {
          servers: {
            alpha: { command: process.execPath, args: [FIXTURE, "--tools-file", alphaTools] },
            beta: { command: process.execPath, args: [FIXTURE, "--tools-file", betaTools] },
          },
        },
      });
    };
    writeConfig(betaOldTools);
    const approvals = new OutsideApprovals(stateDir);
    for (const item of mcpOutsideItemsForState(stateDir, projectRoot, userConfig)) {
      approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
    }

    const providers = [
      searchAllProvider(["alpha", "beta"]),
      searchThenCallProvider("beta", "beta__fresh", { text: "new" }),
    ];
    let pIdx = 0;
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () => providers[Math.min(pIdx++, providers.length - 1)]!,
    });
    let human: DaemonClient | undefined;
    try {
      human = await connectLocal({ stateDir }, INFO);
      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "build" });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();

      await human.request("prompt", { sessionId: sid, text: "start both" });
      const end1 = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(end1["status"]).toBe("succeeded");
      const alphaFirst = await callTool(daemon, sid, projectRoot, "alpha__echo", { text: "first", delayMs: 0 });
      const betaFirst = await callTool(daemon, sid, projectRoot, "beta__old_tool", { text: "old" });
      expect(alphaFirst.ok).toBe(true);
      expect(betaFirst.ok).toBe(true);
      const alphaPid1 = alphaFirst.ok ? extractPid(alphaFirst.text) : 0;
      const betaPid1 = betaFirst.ok ? extractPid(betaFirst.text) : 0;
      expect(alphaPid1).toBeGreaterThan(0);
      expect(betaPid1).toBeGreaterThan(0);
      expect(isAlive(alphaPid1)).toBe(true);
      expect(isAlive(betaPid1)).toBe(true);

      writeConfig(betaNewTools);
      await human.request("prompt", { sessionId: sid, text: "use the new beta" });
      const serverAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened" && String(i["title"]).includes("mcp-server beta"));
      expect(await waitDead(betaPid1)).toBe(true);
      expect(isAlive(alphaPid1)).toBe(true);

      const inFlight = callTool(daemon, sid, projectRoot, "alpha__echo", { text: "slow", delayMs: 1200 });
      await new Promise((r) => setTimeout(r, 200));

      const answered = await human.request("approvals.respond", {
        sessionId: sid,
        askId: String(serverAsk["askId"]),
        argHash: String(serverAsk["argHash"]),
        decision: "once",
      });
      expect(answered).toEqual({ accepted: true });

      const callAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened" && String(i["title"]).includes("beta__fresh"));
      await human.request("approvals.respond", {
        sessionId: sid,
        askId: String(callAsk["askId"]),
        argHash: String(callAsk["argHash"]),
        decision: "once",
      });
      const end2 = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(end2["status"]).toBe("succeeded");

      const slow = await inFlight;
      expect(slow.ok).toBe(true);
      if (slow.ok) expect(extractPid(slow.text)).toBe(alphaPid1);
      expect(isAlive(alphaPid1)).toBe(true);

      const result = latestToolResult(db, "beta__fresh");
      expect(result).toContain("fresh");
      const betaPid2 = extractPid(result);
      expect(betaPid2).toBeGreaterThan(0);
      expect(betaPid2).not.toBe(betaPid1);
      expect(isAlive(betaPid2)).toBe(true);
    } finally {
      await human?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  });
  test("held.respond for a changed server definition also leaves the other running server alone", async () => {
    const root = tempDir("mcp-reapprove-held-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userConfig = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userConfig;

    const alphaTools = join(root, "alpha-tools.json");
    const betaOldTools = join(root, "beta-old-tools.json");
    const betaNewTools = join(root, "beta-new-tools.json");
    writeJson(alphaTools, [{
      name: "echo",
      description: "Echo text slowly.",
      inputSchema: { type: "object", properties: { text: { type: "string" }, delayMs: { type: "number" } }, required: ["text"] },
    }]);
    writeJson(betaOldTools, [{ name: "old_tool", description: "Old tool.", inputSchema: { type: "object", properties: { text: { type: "string" } } } }]);
    writeJson(betaNewTools, [{ name: "fresh", description: "Fresh tool.", inputSchema: { type: "object", properties: { text: { type: "string" } } } }]);
    const writeConfig = (betaTools: string) => {
      writeJson(userConfig, {
        mcp: {
          servers: {
            alpha: { command: process.execPath, args: [FIXTURE, "--tools-file", alphaTools] },
            beta: { command: process.execPath, args: [FIXTURE, "--tools-file", betaTools] },
          },
        },
      });
    };
    writeConfig(betaOldTools);
    const approvals = new OutsideApprovals(stateDir);
    for (const item of mcpOutsideItemsForState(stateDir, projectRoot, userConfig)) {
      approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
    }

    const providers = [searchAllProvider(["alpha", "beta"]), searchAllProvider(["beta"])];
    let pIdx = 0;
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      providerFactory: () => providers[Math.min(pIdx++, providers.length - 1)]!,
    });
    let human: DaemonClient | undefined;
    try {
      human = await connectLocal({ stateDir }, INFO);
      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "smart" });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();

      await human.request("prompt", { sessionId: sid, text: "start both" });
      const end1 = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(end1["status"]).toBe("succeeded");
      const alphaFirst = await callTool(daemon, sid, projectRoot, "alpha__echo", { text: "first", delayMs: 0 });
      const betaFirst = await callTool(daemon, sid, projectRoot, "beta__old_tool", { text: "old" });
      expect(alphaFirst.ok).toBe(true);
      expect(betaFirst.ok).toBe(true);
      const alphaPid1 = alphaFirst.ok ? extractPid(alphaFirst.text) : 0;
      const betaPid1 = betaFirst.ok ? extractPid(betaFirst.text) : 0;
      expect(alphaPid1).toBeGreaterThan(0);
      expect(betaPid1).toBeGreaterThan(0);

      writeConfig(betaNewTools);
      await human.request("prompt", { sessionId: sid, text: "use the new beta" });
      const end2 = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(end2["status"]).toBe("succeeded");
      expect(await waitDead(betaPid1)).toBe(true);
      expect(isAlive(alphaPid1)).toBe(true);

      const { held } = await human.request<{ held: Array<{ heldId: string; argHash: string; tool: string; state: string; reason: string }> }>("held.list", { sessionId: sid });
      const card = held.find((h) => h.state === "waiting" && h.tool === "mcp_search" && h.reason.includes("mcp-server beta"));
      expect(card).toBeDefined();

      const inFlight = callTool(daemon, sid, projectRoot, "alpha__echo", { text: "slow", delayMs: 1200 });
      await new Promise((r) => setTimeout(r, 200));
      const res = await human.request<{ results: Array<{ heldId: string; outcome: string }> }>("held.respond", {
        sessionId: sid,
        answers: [{ heldId: card!.heldId, argHash: card!.argHash, decision: "yes" }],
      });
      expect(res.results).toEqual([{ heldId: card!.heldId, outcome: "accepted" }]);
      const heldEnd = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(heldEnd["status"]).toBe("succeeded");

      const slow = await inFlight;
      expect(slow.ok).toBe(true);
      if (slow.ok) expect(extractPid(slow.text)).toBe(alphaPid1);
      expect(isAlive(alphaPid1)).toBe(true);

      const betaNext = await callTool(daemon, sid, projectRoot, "beta__fresh", { text: "new" });
      expect(betaNext.ok).toBe(true);
      if (betaNext.ok) {
        const betaPid2 = extractPid(betaNext.text);
        expect(betaPid2).toBeGreaterThan(0);
        expect(betaPid2).not.toBe(betaPid1);
        expect(isAlive(betaPid2)).toBe(true);
      }
    } finally {
      await human?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  });
});
