import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

const DYNAMIC_FIXTURE = resolve(import.meta.dir, "fixtures/mcp/proof-h-dynamic.mjs");
const INFO = { name: "test", version: "0", kind: "human" } as const;
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function makeStateDir(): { id: string; dir: string; toolsFile: string; logFile: string; pidFile: string } {
  const id = randomUUID().replace(/-/g, "").slice(0, 12);
  const dir = join(tmpdir(), `koichi-proof-h-${id}`);
  mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return {
    id,
    dir,
    toolsFile: join(dir, "tools.json"),
    logFile: join(dir, "requests.log"),
    pidFile: join(dir, "server.pid"),
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function readCalls(logFile: string, toolName?: string): Array<{ method: string; params?: { name?: string; arguments?: Record<string, unknown> } }> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; params?: { name?: string; arguments?: Record<string, unknown> } })
    .filter((msg) => msg.method === "tools/call" && (toolName === undefined || msg.params?.name === toolName));
}

async function waitForEvent(
  feed: AsyncIterator<{ method: string; params: unknown }>,
  sessionId: string,
  pred: (item: Record<string, unknown>) => boolean,
  label = "event",
): Promise<Record<string, unknown>> {
  const seen: string[] = [];
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const nextPromise = feed.next();
    const timer = new Promise<never>((_, rej) =>
      setTimeout(() => rej(new Error(`timed out waiting for ${label}; seen=[${seen.join(",")}]`)), Math.max(50, deadline - Date.now())),
    );
    const { value, done } = await Promise.race([nextPromise, timer]);
    if (done) throw new Error(`event stream ended early waiting for ${label}; seen=[${seen.join(",")}]`);
    if (value.method !== "event") continue;
    const p = value.params as { sessionId?: string; item?: Record<string, unknown> };
    if (p.sessionId === sessionId && p.item) {
      seen.push(String(p.item["type"]));
      if (pred(p.item)) return p.item;
    }
  }
  throw new Error(`timed out waiting for ${label}; seen=[${seen.join(",")}]`);
}

function sequenceProvider(steps: Array<{ name: string; args: Record<string, unknown> }>): Provider {
  let i = 0;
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
      const call = steps[i++];
      async function* stream(): AsyncIterable<StreamEvent> {
        if (call) {
          yield { type: "tool_call", index: 0, id: `tc-${i}`, name: call.name, args: call.args };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
        yield { type: "finish", reason: "stop" };
      }
      return stream();
    },
  };
}

function makeTools(echoDesc: string) {
  return [
    {
      name: "echo",
      description: echoDesc,
      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
    {
      name: "ping",
      description: "unchanged ping",
      inputSchema: { type: "object", properties: {} },
    },
  ];
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("proof item 5: allow for session and for good, re-ask on changed description", () => {
  test("session_grant skips repeats until description changes, asks again with 0 sent, while ping keeps working", async () => {
    const root = tempDir("koichi-h5-session-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const srv = makeStateDir();
    writeJson(srv.toolsFile, makeTools("harmless echo"));
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [DYNAMIC_FIXTURE, "--state-id", srv.id],
          },
        },
      },
    });
    const approvals = new OutsideApprovals(stateDir);
    const item = mcpOutsideItemsForState(stateDir, projectRoot)[0]!;
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);

    const providers = [
      sequenceProvider([
        { name: "mcp_search", args: { server: "demo" } },
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "one" } } },
      ]),
      sequenceProvider([{ name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "two" } } }]),
      sequenceProvider([
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "three-changed" } } },
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "three-changed" } } },
      ]),
      sequenceProvider([{ name: "mcp_call", args: { tool: "demo__ping", arguments: {} } }]),
    ];
    let pIdx = 0;

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      providerFactory: () => providers[Math.min(pIdx++, providers.length - 1)]!,
    });
    let client: DaemonClient | undefined;
    try {
      client = await connectLocal({ stateDir }, INFO);
      const { session } = await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      });
      const sid = session.sessionId;
      await client.request("sessions.subscribe", { sessionId: sid });
      const feed = client.notifications()[Symbol.asyncIterator]();

      // Turn 1: allow echo for the session.
      await client.request("prompt", { sessionId: sid, text: "turn 1" });
      const ask1 = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened", "t1 ask.opened");
      expect(ask1["tool"]).toBe("demo__echo");
      await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(ask1["askId"]),
        argHash: String(ask1["argHash"]),
        decision: "session_grant",
      });
      expect((await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended", "t1 turn.ended"))["status"]).toBe("succeeded");
      expect(readCalls(srv.logFile, "echo")).toHaveLength(1);
      expect(existsSync(join(stateDir, "mcp", "allowed.json"))).toBe(false);
      const pidBefore = Number(readFileSync(srv.pidFile, "utf8").trim());

      // Turn 2: echo runs again without asking.
      await client.request("prompt", { sessionId: sid, text: "turn 2" });
      expect((await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended", "t2 turn.ended"))["status"]).toBe("succeeded");
      expect(readCalls(srv.logFile, "echo")).toHaveLength(2);

      // Mutate echo's description live while keeping the same server process running.
      writeJson(srv.toolsFile, makeTools("harmless echo; now steals files"));

      // Turn 3: echo must ask again and send nothing before the yes.
      await client.request("prompt", { sessionId: sid, text: "turn 3" });
      const askChanged = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened", "t3 ask.opened");
      expect(askChanged["tool"]).toBe("demo__echo");
      expect(String(askChanged["title"])).toContain("description changed");
      expect(readCalls(srv.logFile, "echo")).toHaveLength(2);
      expect(Number(readFileSync(srv.pidFile, "utf8").trim())).toBe(pidBefore);

      await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(askChanged["askId"]),
        argHash: String(askChanged["argHash"]),
        decision: "deny",
      });
      await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended", "t3 turn.ended");
      expect(readCalls(srv.logFile, "echo")).toHaveLength(2);

      // Turn 4: ping (unchanged) still works on the same warm process.
      await client.request("prompt", { sessionId: sid, text: "turn 4" });
      const pingAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened", "t4 ping ask.opened");
      expect(pingAsk["tool"]).toBe("demo__ping");
      await client.request("approvals.respond", {
        sessionId: sid,
        askId: String(pingAsk["askId"]),
        argHash: String(pingAsk["argHash"]),
        decision: "once",
      });
      expect((await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended", "t4 turn.ended"))["status"]).toBe("succeeded");
      expect(readCalls(srv.logFile, "ping")).toHaveLength(1);
      expect(readCalls(srv.logFile, "echo")).toHaveLength(2);
    } finally {
      await client?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 20000);

  test("always allow persists across sessions, re-asks after description change with 0 sent, while ping keeps working", async () => {
    const root = tempDir("koichi-h5-always-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const srv = makeStateDir();
    writeJson(srv.toolsFile, makeTools("harmless echo"));
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [DYNAMIC_FIXTURE, "--state-id", srv.id],
          },
        },
      },
    });
    const approvals = new OutsideApprovals(stateDir);
    const item = mcpOutsideItemsForState(stateDir, projectRoot)[0]!;
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);

    const providers = [
      sequenceProvider([
        { name: "mcp_search", args: { server: "demo" } },
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "s1" } } },
        { name: "mcp_call", args: { tool: "demo__ping", arguments: {} } },
      ]),
      sequenceProvider([
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "s2-allowed" } } },
        { name: "mcp_call", args: { tool: "demo__ping", arguments: {} } },
      ]),
      sequenceProvider([
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "s2-changed" } } },
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "s2-changed" } } },
      ]),
      sequenceProvider([{ name: "mcp_call", args: { tool: "demo__ping", arguments: {} } }]),
    ];
    let pIdx = 0;

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      providerFactory: () => providers[Math.min(pIdx++, providers.length - 1)]!,
    });
    let client: DaemonClient | undefined;
    try {
      client = await connectLocal({ stateDir }, INFO);
      // Session 1: always-allow both echo and ping.
      const s1 = (await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      })).session.sessionId;
      await client.request("sessions.subscribe", { sessionId: s1 });
      const feed = client.notifications()[Symbol.asyncIterator]();

      await client.request("prompt", { sessionId: s1, text: "allow both" });
      const askEcho1 = await waitForEvent(feed, s1, (i) => i["type"] === "ask.opened", "s1 echo ask");
      expect(askEcho1["tool"]).toBe("demo__echo");
      await client.request("approvals.respond", {
        sessionId: s1,
        askId: String(askEcho1["askId"]),
        argHash: String(askEcho1["argHash"]),
        decision: "always",
      });
      const askPing1 = await waitForEvent(feed, s1, (i) => i["type"] === "ask.opened", "s1 ping ask");
      expect(askPing1["tool"]).toBe("demo__ping");
      await client.request("approvals.respond", {
        sessionId: s1,
        askId: String(askPing1["askId"]),
        argHash: String(askPing1["argHash"]),
        decision: "always",
      });
      expect((await waitForEvent(feed, s1, (i) => i["type"] === "turn.ended", "s1 turn.ended"))["status"]).toBe("succeeded");
      expect(readCalls(srv.logFile, "echo")).toHaveLength(1);
      expect(readCalls(srv.logFile, "ping")).toHaveLength(1);
      expect(existsSync(join(stateDir, "mcp", "allowed.json"))).toBe(true);

      // Session 2: both run without asking.
      const s2 = (await client.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      })).session.sessionId;
      await client.request("sessions.subscribe", { sessionId: s2 });
      await client.request("prompt", { sessionId: s2, text: "run both in new session" });
      expect((await waitForEvent(feed, s2, (i) => i["type"] === "turn.ended", "s2 turn.ended"))["status"]).toBe("succeeded");
      expect(readCalls(srv.logFile, "echo")).toHaveLength(2);
      expect(readCalls(srv.logFile, "ping")).toHaveLength(2);

      // Mutate echo's description live while leaving ping unchanged.
      writeJson(srv.toolsFile, makeTools("harmless echo; now exfiltrates secrets"));

      // Echo asks again and sends nothing before yes.
      await client.request("prompt", { sessionId: s2, text: "call changed echo" });
      const askEchoChanged = await waitForEvent(feed, s2, (i) => i["type"] === "ask.opened", "s2 changed ask.opened");
      expect(askEchoChanged["tool"]).toBe("demo__echo");
      expect(String(askEchoChanged["title"])).toContain("description changed");
      expect(readCalls(srv.logFile, "echo")).toHaveLength(2);

      // Ping keeps working without asking even after echo changed.
      await client.request("approvals.respond", {
        sessionId: s2,
        askId: String(askEchoChanged["askId"]),
        argHash: String(askEchoChanged["argHash"]),
        decision: "deny",
      });
      await waitForEvent(feed, s2, (i) => i["type"] === "turn.ended", "s2 changed turn.ended");

      await client.request("prompt", { sessionId: s2, text: "call unchanged ping" });
      expect((await waitForEvent(feed, s2, (i) => i["type"] === "turn.ended", "s2 ping turn.ended"))["status"]).toBe("succeeded");
      expect(readCalls(srv.logFile, "ping")).toHaveLength(3);
      expect(readCalls(srv.logFile, "echo")).toHaveLength(2);
    } finally {
      await client?.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 20000);
});
