import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { projectRunPaused } from "../src/daemon/project-items.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { applySessionAllow, respondApproval } from "../src/daemon/sessions/approvals.ts";
import { smartOpts } from "../src/daemon/sessions/held.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { argHash } from "../src/gateway/grants.ts";
import { fingerprint, generateKeyPair } from "../src/daemon/auth/handshake.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { ERROR_CODES } from "../src/protocol/errors.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { mcpOutsideItemsForState } from "../src/runtime/mcp-home.ts";
import { runOutsideCommand } from "../src/runtime/outside-cmd.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { askChoices } from "../packages/tui/src/asks.ts";

setDefaultTimeout(30_000);

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const INFO = { name: "test", version: "0", kind: "human" } as const;

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];
const prevTestLog = process.env["TEST_MCP_LOG_PATH"];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

async function addClient(
  stateDir: string,
  person: DaemonClient,
  name: string,
  kind: "human" | "agent",
  scopes: string[],
  projects?: string[],
): Promise<DaemonClient> {
  const keys = generateKeyPair();
  const { client } = await person.request<{ client: { clientId: string } }>("clients.add", {
    name,
    kind,
    scopes,
    publicKey: keys.publicKey,
    ...(projects ? { projects } : {}),
  });
  const host = person.hello["host"] as { daemonId: string; publicKey: string };
  const credential = {
    daemonId: host.daemonId,
    clientId: client.clientId,
    privateKey: keys.privateKey,
    hostFingerprint: fingerprint(host.publicKey),
  };
  return connectLocal({ stateDir, credential }, { ...INFO, kind });
}

function callToolProvider(server: string, tool: string, args: Record<string, unknown>): Provider {
  let step = 0;
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      if (req.toolNames.length === 0) {
        async function* checkStream(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: JSON.stringify({ tools: [] }) };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return checkStream();
      }
      const messages = (req.body.messages ?? []) as Array<{ role?: string; content?: string }>;
      const cur = step++;
      async function* stream(): AsyncIterable<StreamEvent> {
        if (cur === 0) {
          yield { type: "tool_call", index: 0, id: `tc-${cur}`, name: "mcp_search", args: { server } };
          yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        if (cur === 1) {
          yield { type: "tool_call", index: 0, id: `tc-${cur}`, name: "mcp_call", args: { tool, arguments: args } };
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

function singleToolProvider(name: string, args: Record<string, unknown>): Provider {
  let done = false;
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send() {
      async function* stream(): AsyncIterable<StreamEvent> {
        if (!done) {
          done = true;
          yield { type: "tool_call", index: 0, id: "tc-single", name, args };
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

async function waitForEvent(
  feed: AsyncIterator<{ method: string; params: unknown }>,
  sessionId: string,
  pred: (item: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const { value, done } = await feed.next();
    if (done) throw new Error("event stream ended early");
    if (value.method !== "event") continue;
    const p = value.params as { sessionId?: string; item?: Record<string, unknown> };
    if (p.sessionId === sessionId && p.item && pred(p.item)) return p.item;
  }
  throw new Error("timed out waiting for event");
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  if (prevTestLog === undefined) delete process.env["TEST_MCP_LOG_PATH"];
  else process.env["TEST_MCP_LOG_PATH"] = prevTestLog;
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("daemon MCP asks, outside list, and always-allow", () => {
  test("TUI askChoices offers session_grant and always only for server tools", () => {
    const mcpAsk = askChoices({
      askId: "a1",
      turnId: "t1",
      kind: "tool",
      tool: "demo__echo",
      title: "Server: demo\nTool: demo__echo\nHash: abc",
      argHash: "h1",
      sessionAllowable: false,
      alwaysAllowable: true,
    });
    expect(mcpAsk.map((c) => c.decision)).toEqual(["once", "run", "session_grant", "always", "deny"]);

    const normalAsk = askChoices({ askId: "a2", turnId: "t1", kind: "tool", title: "run_cmd", argHash: "h2" });
    expect(normalAsk.map((c) => c.decision)).not.toContain("always");
  });

  test("projectRunPaused sets alwaysAllowable only when mcpDefHash is present", () => {
    const base = defaultCatalog().base;
    const mcpTool = {
      name: "demo__echo",
      mcp: { server: "demo", tool: "echo", defHash: "hash-1" },
      description: "echo",
      inputSchema: base.tools.get("read_file")!.inputSchema,
      schemaVersion: 1,
      tier: "opaque" as const,
      effectClass: "opaque" as const,
      reversibility: "irreversible" as const,
      taintsOutput: true,
      classifyRange: ["opaque" as const],
      classify: () => ({ effectClass: "opaque" as const, readOnly: false, grantKey: "demo__echo#hash-1", outsideWrite: false, runsProjectCode: false }),
      validate: () => null,
      run: async () => "ok",
    };
    const registry = Object.freeze({ ...base, hidden: (name: string) => (name === "demo__echo" ? mcpTool : undefined) });
    const row = { id: 10, run_id: "r1", seq: 1, ts: "2026-01-01T00:00:00Z", parent_id: 9, kind: "run.paused", actor: "kernel" as const, payload: "{}", payload_v: 1, tokens_in: null, tokens_out: null, cost_usd: null };
    const opts = { registry, proposalArgs: () => ({ tool: "demo__echo", args: { msg: "hi" } }) };

    const withoutHash = projectRunPaused(row, { reason: "awaiting-ask", tool: "demo__echo", askScope: "always_ask_class" }, opts) as Record<string, unknown>;
    expect(withoutHash["alwaysAllowable"]).toBeUndefined();

    const withHash = projectRunPaused(row, { reason: "awaiting-ask", tool: "demo__echo", askScope: "always_ask_class", mcpDefHash: "hash-1" }, opts) as Record<string, unknown>;
    expect(withHash["alwaysAllowable"]).toBe(true);
  });

  test("server card then call card; always requires human admin without folder limit and binds to defHash", async () => {
    const root = tempDir("koichi-mcp-daemon-asks-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const toolsFile = join(root, "tools.json");
    const logFile = join(root, "requests.jsonl");
    process.env["TEST_MCP_LOG_PATH"] = logFile;
    writeJson(toolsFile, [{
      name: "echo",
      description: "first description",
      inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
    }]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [FIXTURE, "--tools-file", toolsFile],
            env: { MCP_FIXTURE_LOG: "${TEST_MCP_LOG_PATH}" },
          },
        },
      },
    });

    const providers = [
      callToolProvider("demo", "demo__echo", { msg: "one" }),
      callToolProvider("demo", "demo__echo", { msg: "two" }),
    ];
    let pIdx = 0;
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      // No outsideItems passed here: proves the fallback list in approvals.ts finds mcp-server items.
      providerFactory: () => providers[Math.min(pIdx++, providers.length - 1)]!,
    });
    const clients: DaemonClient[] = [];
    try {
      const human = await connectLocal({ stateDir }, INFO);
      clients.push(human);
      const agent = await addClient(stateDir, human, "bot", "agent", ["read", "operate", "approve", "admin"]);
      clients.push(agent);
      const limited = await addClient(stateDir, human, "scoped", "human", ["read", "operate", "approve", "admin"], [projectRoot]);
      clients.push(limited);

      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "build" });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();

      await human.request("prompt", { sessionId: sid, text: "call echo once" });
      const serverAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(String(serverAsk["title"])).toContain("mcp-server demo");
      expect(serverAsk["grantable"]).toBe(false);
      expect(serverAsk["sessionAllowable"]).toBe(false);
      expect(serverAsk["alwaysAllowable"]).toBeUndefined();

      await human.request("approvals.respond", {
        sessionId: sid,
        askId: String(serverAsk["askId"]),
        argHash: String(serverAsk["argHash"]),
        decision: "once",
      });

      const callAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(callAsk["tool"]).toBe("demo__echo");
      expect(String(callAsk["title"])).toContain("demo__echo");
      expect(String(callAsk["title"])).toContain("Hash:");
      expect(callAsk["grantable"]).toBeUndefined();
      expect(callAsk["sessionAllowable"]).toBe(false);
      expect(callAsk["alwaysAllowable"]).toBe(true);

      const agentErr = await agent.request("approvals.respond", {
        sessionId: sid,
        askId: String(callAsk["askId"]),
        argHash: String(callAsk["argHash"]),
        decision: "always",
      }).catch((e) => e as { code?: number });
      expect((agentErr as { code?: number }).code).toBe(ERROR_CODES.forbidden_scope);

      const limitedErr = await limited.request("approvals.respond", {
        sessionId: sid,
        askId: String(callAsk["askId"]),
        argHash: String(callAsk["argHash"]),
        decision: "always",
      }).catch((e) => e as { code?: number });
      expect((limitedErr as { code?: number }).code).toBe(ERROR_CODES.forbidden_scope);
      expect(existsSync(join(stateDir, "mcp", "allowed.json"))).toBe(false);

      await human.request("approvals.respond", {
        sessionId: sid,
        askId: String(callAsk["askId"]),
        argHash: String(callAsk["argHash"]),
        decision: "always",
      });
      const end1 = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(end1["status"]).toBe("succeeded");

      const allowed = openAllowedTools(stateDir).list();
      expect(allowed).toHaveLength(1);
      expect(allowed[0]!.tool).toBe("demo__echo");
      expect(String(callAsk["title"])).toContain(allowed[0]!.defHash);

      await human.request("prompt", { sessionId: sid, text: "call echo again" });
      const end2 = await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
      expect(end2["status"]).toBe("succeeded");

      const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string }).filter((m) => m.method === "tools/call");
      expect(calls).toHaveLength(2);
    } finally {
      for (const c of clients) await c.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);

  test("session allow carries mcpDefHash and refuses changed or missing hash", async () => {
    const root = tempDir("koichi-mcp-session-allow-hash-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });

    const db = openLog(join(stateDir, "harness.db"));
    const sessions = new SessionStore(db);
    const fanout = new Fanout({ db, sessions, pollMs: 60_000 });
    try {
      const session = sessions.create({ projectRoot, mode: "smart" });
      const runId = sessions.beginTurn(session.sessionId).runId;
      startRun(db, runId, { tier: "direct", profile: "coding" });
      const prop = appendEvent(db, runId, "tool.proposed", { nodeId: "n1", tool: "read_file", args: { path: "a.txt" } }, { actor: "kernel" });
      const hash = argHash("read_file", { path: "a.txt" });
      const deps = { db, sessions, fanout, stateDir, catalog: defaultCatalog() };
      const ctx = {
        connectionId: "c1",
        channel: "pipe" as const,
        client: { clientId: "h1", name: "owner", kind: "human" as const, scopes: ["read", "operate", "approve", "admin"] as ("read" | "operate" | "approve" | "admin")[], projects: [] },
        closed: false,
        bufferedBytes: () => 0,
        sendNotification: () => {},
        close: () => {},
      };
      session.turn = {
        runId,
        controller: new AbortController(),
        phase: "waiting",
        pendingAsk: { askId: `p${prop.id}`, argHash: hash, proposalEventId: prop.id, kind: "tool", tool: "read_file", mcpDefHash: "hash-a" },
        execBase: { mode: "build", projectRoot, stateDir, registry: defaultCatalog().base },
        settled: Promise.resolve(),
      };
      const res = await respondApproval(
        deps,
        { sessionId: session.sessionId, askId: `p${prop.id}`, argHash: hash, decision: "session" },
        ctx,
      );
      expect(res.accepted).toBe(true);
      expect(session.sessionAllows.get(hash)?.mcpDefHash).toBe("hash-a");
      expect(smartOpts(session).holdAsks?.({ tool: "read_file", argHash: hash })).toBe(true);

      session.turn = {
        runId,
        controller: new AbortController(),
        phase: "waiting",
        pendingAsk: { askId: "p-changed", argHash: hash, proposalEventId: prop.id, kind: "tool", tool: "read_file", mcpDefHash: "hash-b" },
        execBase: { mode: "build", projectRoot, stateDir, registry: defaultCatalog().base },
        settled: Promise.resolve(),
      };
      expect(applySessionAllow(deps, session)).toBe(false);

      session.turn.pendingAsk = { askId: "p-missing", argHash: hash, proposalEventId: prop.id, kind: "tool", tool: "read_file" };
      expect(applySessionAllow(deps, session)).toBe(false);

      session.turn.pendingAsk = { askId: "p-same", argHash: hash, proposalEventId: prop.id, kind: "tool", tool: "read_file", mcpDefHash: "hash-a" };
      expect(applySessionAllow(deps, session)).toBe(true);
    } finally {
      fanout.close();
      db.close();
    }
  });

  test("session_grant covers a server tool for the session without writing allowed.json, and always refuses non-MCP tools", async () => {
    const root = tempDir("koichi-mcp-daemon-session-grant-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const toolsFile = join(root, "tools.json");
    const logFile = join(root, "requests.jsonl");
    process.env["TEST_MCP_LOG_PATH"] = logFile;
    writeJson(toolsFile, [{
      name: "echo",
      description: "echo",
      inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
    }]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [FIXTURE, "--tools-file", toolsFile],
            env: { MCP_FIXTURE_LOG: "${TEST_MCP_LOG_PATH}" },
          },
        },
      },
    });
    const approvals = new OutsideApprovals(stateDir);
    for (const item of mcpOutsideItemsForState(stateDir, projectRoot)) {
      approvals.approve(item, inspectItem(item, { projectRoot }), { clientId: "h", name: "o", kind: "human", scopes: ["admin"] });
    }

    const providers = [
      callToolProvider("demo", "demo__echo", { msg: "one" }),
      callToolProvider("demo", "demo__echo", { msg: "two" }),
      singleToolProvider("write_file", { path: join(root, "outside.txt"), content: "hi" }),
    ];
    let pIdx = 0;
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      pollMs: 10,
      requireAuth: true,
      outsideItems: (p) => mcpOutsideItemsForState(stateDir, p),
      providerFactory: () => providers[Math.min(pIdx++, providers.length - 1)]!,
    });
    const clients: DaemonClient[] = [];
    try {
      const human = await connectLocal({ stateDir }, INFO);
      clients.push(human);

      const outLines: string[] = [];
      const errLines: string[] = [];
      const outsideRes = await runOutsideCommand(["list"], {
        stateDir,
        projectRoot,
        io: { stdout: (s) => outLines.push(s), stderr: (s) => errLines.push(s), confirm: async () => false },
      });
      expect(outsideRes.exitCode).toBe(0);
      expect(outLines.join("")).toContain("mcp-server demo");

      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "build" });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();

      await human.request("prompt", { sessionId: sid, text: "first" });
      const ask1 = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      if (ask1["alwaysAllowable"] !== true) throw new Error(`unexpected ask1: ${JSON.stringify(ask1)}`);
      expect(ask1["alwaysAllowable"]).toBe(true);
      await human.request("approvals.respond", {
        sessionId: sid,
        askId: String(ask1["askId"]),
        argHash: String(ask1["argHash"]),
        decision: "session_grant",
      });
      expect((await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended"))["status"]).toBe("succeeded");
      expect(existsSync(join(stateDir, "mcp", "allowed.json"))).toBe(false);

      await human.request("prompt", { sessionId: sid, text: "second" });
      expect((await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended"))["status"]).toBe("succeeded");

      const calls = readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { method?: string }).filter((m) => m.method === "tools/call");
      expect(calls).toHaveLength(2);

      await human.request("prompt", { sessionId: sid, text: "third" });
      const cmdAsk = await waitForEvent(feed, sid, (i) => i["type"] === "ask.opened");
      expect(cmdAsk["alwaysAllowable"]).toBeUndefined();
      const nonMcpErr = await human.request("approvals.respond", {
        sessionId: sid,
        askId: String(cmdAsk["askId"]),
        argHash: String(cmdAsk["argHash"]),
        decision: "always",
      }).catch((e) => e as { code?: number });
      expect((nonMcpErr as { code?: number }).code).toBe(ERROR_CODES.invalid_state);
      await human.request("approvals.respond", {
        sessionId: sid,
        askId: String(cmdAsk["askId"]),
        argHash: String(cmdAsk["argHash"]),
        decision: "deny",
      });
      await waitForEvent(feed, sid, (i) => i["type"] === "turn.ended");
    } finally {
      for (const c of clients) await c.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  }, 15000);
});
