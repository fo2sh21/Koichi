import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compilePrefix } from "../src/context/compiler.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { mcpOutsideItemsForState } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

setDefaultTimeout(30_000);

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

interface Rpc {
  request<T = Record<string, unknown>>(method: string, params: unknown): Promise<T>;
  nextTurnEnd(sessionId: string): Promise<Record<string, unknown>>;
  close(): void;
}

async function connectRpc(endpoint: string): Promise<Rpc> {
  const socket: Socket = await new Promise((res, rej) => {
    const s = connect(endpoint);
    s.once("connect", () => res(s));
    s.once("error", rej);
  });
  const decoder = createLineDecoder();
  let nextId = 1;
  const replies = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  const events: Array<Record<string, unknown>> = [];
  const eventWaiters: Array<{ pred: (m: Record<string, unknown>) => boolean; res: (m: Record<string, unknown>) => void }> = [];
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      if (typeof msg["id"] === "number" && replies.has(msg["id"])) {
        const entry = replies.get(msg["id"])!;
        replies.delete(msg["id"]);
        if (msg["error"]) entry.rej(new Error(JSON.stringify(msg["error"])));
        else entry.res(msg["result"]);
        continue;
      }
      if (msg["method"] === "event") {
        const params = msg["params"] as Record<string, unknown>;
        const idx = eventWaiters.findIndex((w) => w.pred(params));
        if (idx >= 0) eventWaiters.splice(idx, 1)[0]!.res(params);
        else events.push(params);
      }
    }
  });
  const request = <T>(method: string, params: unknown): Promise<T> => {
    const id = nextId++;
    return new Promise<T>((res, rej) => {
      replies.set(id, { res: (v) => res(v as T), rej });
      socket.write(encodeMessage({ jsonrpc: "2.0", id, method, params }));
    });
  };
  await request("initialize", {
    protocolVersion: { min: 1, max: 1 },
    client: { name: "test", version: "0.0.0", kind: "human" },
    capabilities: [],
  });
  return {
    request,
    nextTurnEnd(sessionId: string) {
      const pred = (p: Record<string, unknown>) =>
        p["sessionId"] === sessionId && (p["item"] as Record<string, unknown> | undefined)?.["type"] === "turn.ended";
      const idx = events.findIndex(pred);
      if (idx >= 0) return Promise.resolve(events.splice(idx, 1)[0]!);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error("timed out waiting for turn.ended")), 15000);
        eventWaiters.push({
          pred,
          res: (p) => {
            clearTimeout(timer);
            res(p);
          },
        });
      });
    },
    close() {
      socket.destroy();
    },
  };
}

function serverSearchProvider(getServer: () => string): Provider {
  const searchedFor = new Set<string>();
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      const server = getServer();
      async function* stream(): AsyncIterable<StreamEvent> {
        if (!searchedFor.has(server) && req.toolNames.includes("mcp_search")) {
          searchedFor.add(server);
          yield { type: "tool_call", index: 0, id: `tc-${server}`, name: "mcp_search", args: { server } };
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

function echoCallProvider(server: string, tool: string, args: Record<string, unknown>, idPrefix: string): Provider {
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
          yield { type: "tool_call", index: 0, id: `${idPrefix}-1`, name: "mcp_search", args: { server } };
          yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        if (cur === 1) {
          yield { type: "tool_call", index: 0, id: `${idPrefix}-2`, name: "mcp_call", args: { tool, arguments: args } };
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

function extractPid(text: string): number {
  const m = /"pid"\s*:\s*(\d+)/.exec(text) ?? /\\"pid\\"\s*:\s*(\d+)/.exec(text);
  return m ? Number(m[1]) : 0;
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("daemon session MCP lifecycle", () => {
  test("nothing configured leaves no mcp files, no bridge tools, and identical prompt and version", async () => {
    const root = tempDir("koichi-mcp-daemon-none-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const catalog = defaultCatalog();
    const seenToolNames: string[][] = [];
    const provider: Provider = {
      id: "fake",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      send(req) {
        seenToolNames.push([...req.toolNames]);
        async function* stream(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: "ok" };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return stream();
      },
    };
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({ catalog, stateDir, db, requireAuth: false, pollMs: 10, providerFactory: () => provider });
    const rpc = await connectRpc(daemon.endpoint);
    try {
      const { session } = await rpc.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "build" });
      await rpc.request("sessions.subscribe", { sessionId: session.sessionId });
      await rpc.request("prompt", { sessionId: session.sessionId, text: "hello" });
      await rpc.nextTurnEnd(session.sessionId);

      const rec = daemon.sessions.get(session.sessionId)!;
      expect(rec.mcp).toBeUndefined();
      expect(rec.registry?.version).toBe(catalog.base.version);
      expect(seenToolNames[0]).not.toContain("mcp_search");
      expect(seenToolNames[0]).not.toContain("mcp_call");
      expect(compilePrefix(rec.registry!)).toEqual(compilePrefix(catalog.base));
      expect(existsSync(join(stateDir, "mcp"))).toBe(false);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });

  test("reuses server across turns, handles config edits between turns, and stops on delete and daemon close", async () => {
    const root = tempDir("koichi-mcp-daemon-lifecycle-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const pidA = join(root, "a.pid");
    const pidB1 = join(root, "b1.pid");
    const toolsFile = join(root, "tools.json");
    writeJson(toolsFile, [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }]);
    writeJson(userPath, {
      mcp: {
        servers: {
          alpha: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsFile, "--pid-file", pidA] },
          beta: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsFile, "--pid-file", pidB1] },
        },
      },
    });
    const approvals = new OutsideApprovals(stateDir);
    for (const item of mcpOutsideItemsForState(stateDir, projectRoot)) {
      approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
    }

    let targetServer = "alpha";
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      requireAuth: false,
      pollMs: 10,
      outsideItems: (p) => mcpOutsideItemsForState(stateDir, p),
      providerFactory: () => serverSearchProvider(() => targetServer),
    });
    const rpc = await connectRpc(daemon.endpoint);
    try {
      const { session } = await rpc.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "auto" });
      await rpc.request("sessions.subscribe", { sessionId: session.sessionId });

      await rpc.request("prompt", { sessionId: session.sessionId, text: "turn 1" });
      await rpc.nextTurnEnd(session.sessionId);
      const alphaPid1 = Number(readFileSync(pidA, "utf8").trim());
      expect(isAlive(alphaPid1)).toBe(true);

      targetServer = "beta";
      await rpc.request("prompt", { sessionId: session.sessionId, text: "turn 2" });
      await rpc.nextTurnEnd(session.sessionId);
      const betaPid1 = Number(readFileSync(pidB1, "utf8").trim());
      expect(isAlive(alphaPid1)).toBe(true);
      expect(isAlive(betaPid1)).toBe(true);

      writeJson(userPath, {
        mcp: {
          servers: {
            alpha: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsFile, "--pid-file", pidA] },
          },
        },
      });
      targetServer = "alpha";
      await rpc.request("prompt", { sessionId: session.sessionId, text: "turn 3" });
      await rpc.nextTurnEnd(session.sessionId);
      expect(isAlive(alphaPid1)).toBe(true);
      expect(await waitDead(betaPid1)).toBe(true);

      await rpc.request("sessions.delete", { sessionId: session.sessionId });
      expect(await waitDead(alphaPid1)).toBe(true);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  });

  test("two sessions run separate processes without blocking each other, and a fork gets its own process", async () => {
    const root = tempDir("koichi-mcp-daemon-multi-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const toolsFile = join(root, "tools.json");
    writeJson(toolsFile, [{
      name: "echo",
      description: "echo text",
      inputSchema: { type: "object", properties: { msg: { type: "string" }, delayMs: { type: "number" } }, required: ["msg"] },
    }]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsFile] },
        },
      },
    });
    const approvals = new OutsideApprovals(stateDir);
    for (const item of mcpOutsideItemsForState(stateDir, projectRoot)) {
      approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
    }

      const providers: Provider[] = [
        echoCallProvider("demo", "demo__echo", { msg: "s1", delayMs: 0 }, "s1"),
        serverSearchProvider(() => "demo"),
        echoCallProvider("demo", "demo__echo", { msg: "fork", delayMs: 0 }, "sf"),
      ];
      let pIdx = 0;
      const db = openLog(join(stateDir, "harness.db"));
      const daemon = await startDaemon({
        catalog: defaultCatalog(),
        stateDir,
        db,
        requireAuth: false,
        pollMs: 10,
        outsideItems: (p) => mcpOutsideItemsForState(stateDir, p),
        providerFactory: () => providers[Math.min(pIdx++, providers.length - 1)]!,
      });
      const rpc = await connectRpc(daemon.endpoint);
      try {
        const s1 = (await rpc.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "auto" })).session.sessionId;
        const s2 = (await rpc.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot, mode: "auto" })).session.sessionId;
        await rpc.request("sessions.subscribe", { sessionId: s1 });
        await rpc.request("sessions.subscribe", { sessionId: s2 });

        await rpc.request("prompt", { sessionId: s1, text: "start s1" });
        await rpc.nextTurnEnd(s1);
        await rpc.request("prompt", { sessionId: s2, text: "start s2" });
        await rpc.nextTurnEnd(s2);

        const readLastToolResult = (sid: string): string => {
          const rows = db.query("SELECT payload FROM events WHERE run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?) AND kind = 'tool.result' ORDER BY id DESC LIMIT 1").all(sid) as Array<{ payload: string }>;
          return rows[0]?.payload ?? "";
        };

        const rec1 = daemon.sessions.get(s1)!;
        const rec2 = daemon.sessions.get(s2)!;
        expect(rec1.mcp).toBeDefined();
        expect(rec2.mcp).toBeDefined();
        expect(rec1.mcp).not.toBe(rec2.mcp);

        const finishOrder: string[] = [];
        const call1 = (rec1.mcp!.lookup("demo__echo")!.run(
          { msg: "slow", delayMs: 1200 },
          { projectRoot, runId: "r1", sessionId: s1, mcp: rec1.mcp, mcpCall: { sessionId: s1, projectRoot, mayStart: true, acceptClean: false } },
        ) as Promise<unknown>).then((out) => { finishOrder.push("s1"); return String(out); });
        await new Promise((r) => setTimeout(r, 100));
        const call2 = (rec2.mcp!.lookup("demo__echo")!.run(
          { msg: "fast", delayMs: 0 },
          { projectRoot, runId: "r2", sessionId: s2, mcp: rec2.mcp, mcpCall: { sessionId: s2, projectRoot, mayStart: true, acceptClean: false } },
        ) as Promise<unknown>).then((out) => { finishOrder.push("s2"); return String(out); });
        const [out1, out2] = await Promise.all([call1, call2]);
        expect(finishOrder[0]).toBe("s2");
        const pid1 = extractPid(out1);
        const pid2 = extractPid(out2);
        expect(pid1).toBeGreaterThan(0);
        expect(pid2).toBeGreaterThan(0);
        expect(pid1).not.toBe(pid2);

        const ckptRow = db.query("SELECT id FROM checkpoints WHERE run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?) ORDER BY id DESC LIMIT 1").get(s1) as { id: number } | null;
        expect(ckptRow).not.toBeNull();
        const forked = await rpc.request<{ session: { sessionId: string } }>("sessions.fork", {
          sessionId: s1,
          checkpointId: String(ckptRow!.id),
          mode: "conversation",
        });
        const sf = forked.session.sessionId;
        await rpc.request("sessions.subscribe", { sessionId: sf });
        await rpc.request("prompt", { sessionId: sf, text: "fork" });
        await rpc.nextTurnEnd(sf);
        const pidF = extractPid(readLastToolResult(sf));
        expect(pidF).toBeGreaterThan(0);
        expect(pidF).not.toBe(pid1);

        await rpc.request("sessions.archive", { sessionId: sf });
        expect(await waitDead(pidF)).toBe(true);
        expect(isAlive(pid1)).toBe(true);
        expect(isAlive(pid2)).toBe(true);
      } finally {
        rpc.close();
        await daemon.close();
        db.close();
      }
  }, 15000);

  test("daemon shutdown stops MCP servers owned by an active runs.start graph run", async () => {
    const root = tempDir("koichi-mcp-daemon-runs-start-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const pidFile = join(root, "run-server.pid");
    const toolsFile = join(root, "tools.json");
    writeJson(toolsFile, [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsFile, "--pid-file", pidFile] },
        },
      },
    });
    const approvals = new OutsideApprovals(stateDir);
    for (const item of mcpOutsideItemsForState(stateDir, projectRoot)) {
      approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
    }

    let holdModel!: () => void;
    const modelHeld = new Promise<void>((res) => {
      holdModel = res;
    });
    let step = 0;
    const provider: Provider = {
      id: "fake",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      send(req, signal) {
        if (req.toolNames.length === 0) {
          async function* checkStream(): AsyncIterable<StreamEvent> {
            yield { type: "text", delta: JSON.stringify({ tools: [] }) };
            yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
            yield { type: "finish", reason: "stop" };
          }
          return checkStream();
        }
        const cur = step++;
        async function* stream(): AsyncIterable<StreamEvent> {
          if (cur === 0) {
            yield { type: "tool_call", index: 0, id: "rs-1", name: "mcp_search", args: { server: "demo" } };
            yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
            yield { type: "finish", reason: "tool_calls" };
            return;
          }
          holdModel();
          await new Promise<void>((res) => {
            if (signal?.aborted) { res(); return; }
            signal?.addEventListener("abort", () => res(), { once: true });
          });
          yield { type: "text", delta: "stopped" };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return stream();
      },
    };

    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir,
      db,
      requireAuth: false,
      pollMs: 10,
      outsideItems: (p) => mcpOutsideItemsForState(stateDir, p),
      providerFactory: () => provider,
    });
    const rpc = await connectRpc(daemon.endpoint);
    try {
      await rpc.request("runs.start", {
        mode: "auto",
        projectRoot,
        manifest: {
          version: "1",
          id: "m-mcp-close",
          tier: "auto",
          entryNodeId: "loop-1",
          nodes: [{ id: "loop-1", kind: "loop", prompt: "search demo and wait" }],
          edges: [],
        },
      });
      await modelHeld;
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(pid).toBeGreaterThan(0);
      expect(isAlive(pid)).toBe(true);
      rpc.close();
      await daemon.close();
      expect(await waitDead(pid)).toBe(true);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  }, 15000);
});
