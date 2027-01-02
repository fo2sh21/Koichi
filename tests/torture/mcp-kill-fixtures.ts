import { connect, type Socket } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../../src/core/app-name.ts";
import { openLog } from "../../src/core/event-log.ts";
import type { SqlDb } from "../../src/core/sqlite.ts";
import { startDaemon, type Daemon } from "../../src/daemon/server.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../../src/outside/approvals.ts";
import { inspectItem } from "../../src/outside/inspect.ts";
import { createLineDecoder, encodeMessage } from "../../src/protocol/framing.ts";
import type { Provider, StreamEvent } from "../../src/providers/types.ts";
import { mcpOutsideItemsForState } from "../../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../../src/tools/catalog.ts";
import type { Scratch } from "./fixtures.ts";

export * from "./mcp-kill-checks.ts";

export const HUMAN_ADMIN: Approver = { clientId: "human-1", name: "owner", kind: "human", scopes: ["admin"] };
export const MARKER_SERVER = resolve(import.meta.dir, "mcp-marker-server.mjs");
export const HTTP_SERVER = resolve(import.meta.dir, "mcp-http-server.mjs");
export const DAEMON_CHILD = resolve(import.meta.dir, "daemon-child.ts");

export interface KillPaths {
  modeFile: string;
  marker: string;
  log: string;
  effect: string;
  pidFile: string;
  childPidFile: string;
  gateFile: string;
}

export interface KillEnv {
  s: Scratch;
  userConfig: string;
  skillsHome: string;
  paths: KillPaths;
  restore: () => void;
}

export function setupKillEnv(s: Scratch, serverName: string): KillEnv {
  const prevConfig = process.env[USER_CONFIG_ENV];
  const prevSkills = process.env["KOICHI_SKILLS_HOME"];
  const userConfig = join(s.base, "config.json");
  const skillsHome = join(s.base, "skills");
  mkdirSync(skillsHome, { recursive: true });
  process.env[USER_CONFIG_ENV] = userConfig;
  process.env["KOICHI_SKILLS_HOME"] = skillsHome;
  const paths: KillPaths = {
    modeFile: join(s.base, "mcp-mode.txt"),
    marker: join(s.base, "mcp-marker.log"),
    log: join(s.base, "mcp-requests.jsonl"),
    effect: join(s.base, "mcp-effects.log"),
    pidFile: join(s.base, "mcp-pids.txt"),
    childPidFile: join(s.base, "mcp-child-pids.txt"),
    gateFile: join(s.base, "mcp-gate.txt"),
  };
  writeFileSync(paths.modeFile, "normal");
  const restore = () => {
    if (prevConfig === undefined) delete process.env[USER_CONFIG_ENV];
    else process.env[USER_CONFIG_ENV] = prevConfig;
    if (prevSkills === undefined) delete process.env["KOICHI_SKILLS_HOME"];
    else process.env["KOICHI_SKILLS_HOME"] = prevSkills;
  };
  return { s, userConfig, skillsHome, paths, restore };
}

export function setMode(paths: KillPaths, mode: string): void {
  writeFileSync(paths.modeFile, mode);
}

export function approveConfigured(env: KillEnv, root = env.s.root): void {
  const approvals = new OutsideApprovals(env.s.stateDir);
  for (const item of mcpOutsideItemsForState(env.s.stateDir, root)) {
    approvals.approve(item, inspectItem(item, { projectRoot: root }), HUMAN_ADMIN);
  }
}

export function configureLocal(env: KillEnv, serverName: string): void {
  writeFileSync(
    env.userConfig,
    JSON.stringify({
      mcp: {
        servers: {
          [serverName]: {
            command: process.execPath,
            args: [
              MARKER_SERVER,
              "--mode-file", env.paths.modeFile,
              "--marker-file", env.paths.marker,
              "--log", env.paths.log,
              "--effect", env.paths.effect,
              "--pid-file", env.paths.pidFile,
              "--child-pid-file", env.paths.childPidFile,
            ],
          },
        },
      },
    }),
  );
  approveConfigured(env);
}

export function configureHttp(env: KillEnv, serverName: string, url: string): void {
  writeFileSync(env.userConfig, JSON.stringify({ mcp: { servers: { [serverName]: { url } } } }));
  approveConfigured(env);
}

export type FakeStep = "search" | { callId: string; tool?: string };

export function turnProvider(server: string, tool: string, steps: readonly FakeStep[]): Provider {
  let step = 0;
  const usage = { inputTokens: 1, outputTokens: 1 };
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      if (req.toolNames.length === 0) {
        return (async function* (): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: JSON.stringify({ results: [] }) };
          yield { type: "usage", usage };
          yield { type: "finish", reason: "stop" };
        })();
      }
      const cur = step++;
      return (async function* (): AsyncIterable<StreamEvent> {
        const item = steps[cur];
        if (item === "search") {
          yield { type: "tool_call", index: 0, id: `fake-${cur}-search`, name: MCP_SEARCH_TOOL, args: { server } };
          yield { type: "usage", usage };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        if (item !== undefined) {
          yield {
            type: "tool_call",
            index: 0,
            id: `fake-${cur}-call`,
            name: MCP_CALL_TOOL,
            args: { tool: item.tool ?? `${server}__${tool}`, arguments: { callId: item.callId } },
          };
          yield { type: "usage", usage };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage };
        yield { type: "finish", reason: "stop" };
      })();
    },
  };
}

export function planProvider(server: string, tool: string, plans: FakeStep[][]): () => Provider {
  let index = 0;
  return () => turnProvider(server, tool, plans[index++] ?? []);
}

export interface Rpc {
  request<T = Record<string, unknown>>(method: string, params: unknown): Promise<T>;
  nextTurnEnd(sessionId: string, timeoutMs?: number, excludeTurnId?: string): Promise<Record<string, unknown>>;
  close(): void;
}

export async function connectRpc(endpoint: string): Promise<Rpc> {
  const socket: Socket = await new Promise((res, rej) => {
    const s = connect(endpoint);
    s.once("connect", () => res(s));
    s.once("error", rej);
  });
  socket.on("error", () => {});
  const decoder = createLineDecoder();
  let nextId = 1;
  const replies = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();
  const events: Array<Record<string, unknown>> = [];
  const waiters: Array<{ pred: (p: Record<string, unknown>) => boolean; res: (p: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }> = [];
  const failAll = (err: Error) => {
    for (const entry of replies.values()) entry.rej(err);
    replies.clear();
  };
  socket.on("close", () => failAll(new Error("rpc connection closed")));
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
      if (msg["method"] !== "event") continue;
      const params = msg["params"] as Record<string, unknown>;
      const idx = waiters.findIndex((w) => w.pred(params));
      if (idx >= 0) {
        const waiter = waiters.splice(idx, 1)[0]!;
        clearTimeout(waiter.timer);
        waiter.res(params);
      } else {
        events.push(params);
      }
    }
  });
  const request = <T,>(method: string, params: unknown): Promise<T> => {
    if (socket.destroyed) return Promise.reject(new Error("rpc connection closed"));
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
    nextTurnEnd(sessionId, timeoutMs = 12_000, excludeTurnId) {
      const pred = (p: Record<string, unknown>) => {
        if (p["sessionId"] !== sessionId) return false;
        const item = p["item"] as Record<string, unknown> | undefined;
        if (item?.["type"] !== "turn.ended") return false;
        return excludeTurnId === undefined || item["turnId"] !== excludeTurnId;
      };
      const idx = events.findIndex(pred);
      if (idx >= 0) return Promise.resolve(events.splice(idx, 1)[0]!);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          const at = waiters.findIndex((w) => w.timer === timer);
          if (at >= 0) waiters.splice(at, 1);
          rej(new Error("timed out waiting for turn.ended"));
        }, timeoutMs);
        waiters.push({
          pred,
          timer,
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

export interface DaemonHarness {
  db: SqlDb;
  daemon: Daemon;
  rpc: Rpc;
}

export async function startHarness(env: KillEnv, providerFactory: () => Provider): Promise<DaemonHarness> {
  const db = openLog(env.s.dbPath);
  const daemon = await startDaemon({
    catalog: defaultCatalog(),
    stateDir: env.s.stateDir,
    db,
    requireAuth: false,
    pollMs: 10,
    outsideItems: (p) => mcpOutsideItemsForState(env.s.stateDir, p),
    providerFactory,
  });
  const rpc = await connectRpc(daemon.endpoint);
  return { db, daemon, rpc };
}

export async function createSession(rpc: Rpc, projectRoot: string, mode = "auto"): Promise<string> {
  const { session } = await rpc.request<{ session: { sessionId: string } }>("sessions.create", {
    projectRoot,
    mode,
    attended: false,
  });
  await rpc.request("sessions.subscribe", { sessionId: session.sessionId });
  return session.sessionId;
}

export async function promptToEnd(rpc: Rpc, sessionId: string, text: string, excludeTurnId?: string): Promise<Record<string, unknown>> {
  const ended = rpc.nextTurnEnd(sessionId, 12_000, excludeTurnId);
  await rpc.request("prompt", { sessionId, text });
  return ended;
}

