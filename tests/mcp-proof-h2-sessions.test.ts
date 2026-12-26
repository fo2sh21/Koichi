import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { mcpOutsideItemsForState } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];
const savedEnv = new Map<string, string | undefined>();

function setTempEnvVar(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

function tempEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(root);
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const userPath = join(root, "config.json");
  const logFile = join(root, "server.log");
  const toolsFile = join(root, "tools.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  process.env[USER_CONFIG_ENV] = userPath;
  const tag = prefix.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  const toolsEnv = `H2_TOOLS_${tag}`;
  const logEnv = `H2_LOG_${tag}`;
  setTempEnvVar(toolsEnv, toolsFile);
  setTempEnvVar(logEnv, logFile);
  return { root, stateDir, projectRoot, userPath, logFile, toolsFile, toolsEnv, logEnv };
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

function readLoggedCalls(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((msg) => msg["method"] === "tools/call");
}

function extractPid(text: string): number {
  const m = /"pid"\s*:\s*(\d+)/.exec(text) ?? /\\"pid\\"\s*:\s*(\d+)/.exec(text);
  return m ? Number(m[1]) : 0;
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
          yield { type: "tool_call", index: 0, id: `${idPrefix}-1`, name: MCP_SEARCH_TOOL, args: { server } };
          yield { type: "usage", usage: { inputTokens: 2, outputTokens: 2 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        if (cur === 1) {
          yield { type: "tool_call", index: 0, id: `${idPrefix}-2`, name: MCP_CALL_TOOL, args: { tool, arguments: args } };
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

async function connectRpc(endpoint: string) {
  const socket: Socket = await new Promise((res, rej) => {
    const s = connect(endpoint);
    s.once("connect", () => res(s));
    s.once("error", rej);
  });
  const decoder = createLineDecoder();
  let nextId = 1;
  const replies = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  const events: Array<Record<string, unknown>> = [];
  const waiters: Array<{ pred: (p: Record<string, unknown>) => boolean; res: (p: Record<string, unknown>) => void }> = [];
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
        const idx = waiters.findIndex((w) => w.pred(params));
        if (idx >= 0) waiters.splice(idx, 1)[0]!.res(params);
        else events.push(params);
      }
    }
  });
  const request = <T = Record<string, unknown>>(method: string, params: unknown): Promise<T> => {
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
        waiters.push({ pred, res: (p) => { clearTimeout(timer); res(p); } });
      });
    },
    close: () => socket.destroy(),
  };
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("multi-session and fork process isolation proof", () => {
  test("two sessions and a fork use three distinct live processes; ending one leaves the others alive", async () => {
    const env = tempEnv("koichi-h2-sessions-");
    writeJson(env.toolsFile, [
      {
        name: "echo",
        description: "Echo text and pid.",
        inputSchema: { type: "object", properties: { msg: { type: "string" } }, required: ["msg"] },
      },
    ]);
    writeJson(env.userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [FIXTURE],
            env: {
              MCP_FIXTURE_TOOLS_FILE: `\${${env.toolsEnv}}`,
              MCP_FIXTURE_LOG: `\${${env.logEnv}}`,
            },
          },
        },
      },
    });
    const approvals = new OutsideApprovals(env.stateDir);
    for (const item of mcpOutsideItemsForState(env.stateDir, env.projectRoot)) {
      approvals.approve(item, inspectItem(item, { projectRoot: env.projectRoot }), HUMAN_ADMIN);
    }

    const providers = [
      echoCallProvider("demo", "demo__echo", { msg: "from-s1" }, "s1"),
      echoCallProvider("demo", "demo__echo", { msg: "from-s2" }, "s2"),
      echoCallProvider("demo", "demo__echo", { msg: "from-fork" }, "sf"),
    ];
    let idx = 0;
    const db = openLog(join(env.stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir: env.stateDir,
      db,
      requireAuth: false,
      pollMs: 10,
      outsideItems: (p) => mcpOutsideItemsForState(env.stateDir, p),
      providerFactory: () => providers[Math.min(idx++, providers.length - 1)]!,
    });
    const rpc = await connectRpc(daemon.endpoint);
    const readLastToolResult = (sid: string): string => {
      const row = db
        .query("SELECT payload FROM events WHERE run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?) AND kind = 'tool.result' ORDER BY id DESC LIMIT 1")
        .get(sid) as { payload: string } | null;
      return row?.payload ?? "";
    };
    try {
      const s1 = (await rpc.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: env.projectRoot, mode: "auto" })).session.sessionId;
      const s2 = (await rpc.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: env.projectRoot, mode: "auto" })).session.sessionId;
      await rpc.request("sessions.subscribe", { sessionId: s1 });
      await rpc.request("sessions.subscribe", { sessionId: s2 });

      await rpc.request("prompt", { sessionId: s1, text: "call echo from s1" });
      await rpc.nextTurnEnd(s1);
      const pid1 = extractPid(readLastToolResult(s1));

      await rpc.request("prompt", { sessionId: s2, text: "call echo from s2" });
      await rpc.nextTurnEnd(s2);
      const pid2 = extractPid(readLastToolResult(s2));

      const ckpt = db
        .query("SELECT id FROM checkpoints WHERE run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?) ORDER BY id DESC LIMIT 1")
        .get(s1) as { id: number } | null;
      expect(ckpt).not.toBeNull();
      const sf = (await rpc.request<{ session: { sessionId: string } }>("sessions.fork", {
        sessionId: s1,
        checkpointId: String(ckpt!.id),
        mode: "conversation",
      })).session.sessionId;
      await rpc.request("sessions.subscribe", { sessionId: sf });
      await rpc.request("prompt", { sessionId: sf, text: "call echo from fork" });
      await rpc.nextTurnEnd(sf);
      const pidF = extractPid(readLastToolResult(sf));

      // All three PIDs must be distinct and really alive.
      expect(pid1).toBeGreaterThan(0);
      expect(pid2).toBeGreaterThan(0);
      expect(pidF).toBeGreaterThan(0);
      expect(new Set([pid1, pid2, pidF]).size).toBe(3);
      expect(isAlive(pid1)).toBe(true);
      expect(isAlive(pid2)).toBe(true);
      expect(isAlive(pidF)).toBe(true);

      // Fixture server really logged all 3 calls with their distinct arguments.
      const loggedMsgs = readLoggedCalls(env.logFile).map((c) => ((c["params"] as Record<string, unknown>)["arguments"] as Record<string, unknown>)["msg"]);
      expect(loggedMsgs.sort()).toEqual(["from-fork", "from-s1", "from-s2"]);

      // Ending the fork kills only pidF.
      await rpc.request("sessions.archive", { sessionId: sf });
      expect(await waitDead(pidF)).toBe(true);
      expect(isAlive(pid1)).toBe(true);
      expect(isAlive(pid2)).toBe(true);

      // Deleting s1 kills only pid1.
      await rpc.request("sessions.delete", { sessionId: s1 });
      expect(await waitDead(pid1)).toBe(true);
      expect(isAlive(pid2)).toBe(true);

      // Closing the daemon kills pid2.
      rpc.close();
      await daemon.close();
      expect(await waitDead(pid2)).toBe(true);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  }, 20000);
});
