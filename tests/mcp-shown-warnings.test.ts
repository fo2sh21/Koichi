import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { MAX_SHOWN_IN_FULL_TOKENS } from "../src/mcp/service.ts";
import type { McpListing } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider } from "../src/providers/stub.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { openMcpSetForProject, reportMcpWarnings } from "../src/runtime/mcp-home.ts";
import { resolveGraphRunSetup } from "../src/runtime/graph-run.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { loadMcpServers } from "../src/config/mcp.ts";

setDefaultTimeout(30_000);

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-shown-warn-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userPath = join(base, "config.json");
  const serverProg = join(base, "never-started.mjs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  writeFileSync(serverProg, "// fixture placeholder\n");
  process.env[USER_CONFIG_ENV] = userPath;
  return { base, stateDir, projectRoot, userPath, serverProg };
}

function approveServer(env: ReturnType<typeof tempEnv>, name: string): string {
  const warnings: string[] = [];
  const cfg = loadMcpServers({ userPath: env.userPath, projectRoot: env.projectRoot, warnings });
  const entry = cfg.servers.find((s) => s.item.name === name)!;
  const seen = inspectItem(entry.item, { projectRoot: env.projectRoot });
  new OutsideApprovals(env.stateDir).approve(entry.item, seen, {
    clientId: "tester",
    name: "Tester",
    kind: "human",
    scopes: ["admin"],
  });
  return seen.hash;
}

function writeConfig(env: ReturnType<typeof tempEnv>, mcp: Record<string, unknown>): void {
  writeFileSync(env.userPath, JSON.stringify({ mcp }));
}

function captureErrors(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const { error, warn } = console;
  const capture = (...args: unknown[]): void => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  Object.assign(console, { error: capture, warn: capture });
  return { lines, restore: () => void Object.assign(console, { error, warn }) };
}

function wireTokens(defs: Array<{ name: string; description: string; inputSchema: { rawJsonSchema?: Record<string, unknown> } }>): number {
  const wire = defs.map((d) => ({
    type: "function",
    function: { name: d.name, description: d.description, parameters: d.inputSchema.rawJsonSchema ?? {} },
  }));
  return Math.ceil(Buffer.byteLength(JSON.stringify(wire), "utf8") / 3);
}

describe("shown-in-full tool limit and warnings", () => {
  test("measures the wire tool object and reports every dropped tool", () => {
    const env = tempEnv();
    const tools: McpListing["tools"] = [];
    const showInFull: string[] = [];
    for (let i = 0; i < 400; i++) {
      showInFull.push(`small__t_${i}`);
      tools.push({ name: `t_${i}`, description: "Small tool description", inputSchema: { type: "object", properties: { q: { type: "string" } } } });
    }
    writeConfig(env, { servers: { small: { command: env.serverProg, args: [] } }, showInFull });
    const hash = approveServer(env, "small");
    openDefinitionStore(env.stateDir).remember("small", hash, { protocol: "legacy", tools, resources: [] });
    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userPath })!;
    try {
      const shown = mcp.shownInFull();
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.length).toBeLessThan(tools.length);
      expect(wireTokens(shown)).toBeLessThanOrEqual(MAX_SHOWN_IN_FULL_TOKENS);
      const warnings = mcp.warnings();
      expect(warnings.some((w) => w.includes("small__t_399") && w.includes("10,000-token limit"))).toBe(true);
      expect(warnings.length).toBe(tools.length - shown.length);
    } finally {
      void mcp.close();
    }
  });

  test("CLI run setup prints each distinct dropped-tool warning once", () => {
    const env = tempEnv();
    writeConfig(env, {
      servers: { srv: { command: env.serverProg, args: [] } },
      showInFull: ["srv__clash", "srv__CLASH"],
    });
    const hash = approveServer(env, "srv");
    openDefinitionStore(env.stateDir).remember("srv", hash, {
      protocol: "legacy",
      tools: [
        { name: "clash", description: "One.", inputSchema: { type: "object" } },
        { name: "CLASH", description: "Two.", inputSchema: { type: "object" } },
      ],
      resources: [],
    });
    const cap = captureErrors();
    try {
      const setup = resolveGraphRunSetup({
        catalog: defaultCatalog(),
        mode: "build",
        projectRoot: env.projectRoot,
        stateDir: env.stateDir,
        flagProviders: [],
        alwaysAllow: false,
        approvePlan: false,
        notifyOnly: false,
        attachPaths: [],
        providerFactory: () => createStubProvider([]),
      });
      expect(setup.ok).toBe(true);
      if (!setup.ok) return;
      const clashLines = cap.lines.filter((l) => l.includes("tool names clash"));
      expect(clashLines).toHaveLength(1);
      expect(clashLines[0]).toContain("srv__clash, srv__CLASH");
      const again: string[] = [];
      reportMcpWarnings(setup.execOpts.mcp, (w) => again.push(w));
      expect(again).toEqual([]);
      const second = resolveGraphRunSetup({
        catalog: defaultCatalog(),
        mode: "build",
        projectRoot: env.projectRoot,
        stateDir: env.stateDir,
        flagProviders: [],
        alwaysAllow: false,
        approvePlan: false,
        notifyOnly: false,
        attachPaths: [],
        providerFactory: () => createStubProvider([]),
      });
      expect(second.ok).toBe(true);
      expect(cap.lines.filter((l) => l.includes("tool names clash"))).toHaveLength(2);
    } finally {
      cap.restore();
    }
  });

  test("koichi mcp list shows dropped-tool warnings", async () => {
    const env = tempEnv();
    writeConfig(env, {
      servers: { srv: { command: env.serverProg, args: [] } },
      showInFull: ["srv__clash", "srv__CLASH"],
    });
    const hash = approveServer(env, "srv");
    openDefinitionStore(env.stateDir).remember("srv", hash, {
      protocol: "legacy",
      tools: [
        { name: "clash", description: "One.", inputSchema: { type: "object" } },
        { name: "CLASH", description: "Two.", inputSchema: { type: "object" } },
      ],
      resources: [],
    });
    const out: string[] = [];
    const err: string[] = [];
    const io: McpCommandIO = { stdout: (s) => out.push(s), stderr: (s) => err.push(s), interactive: false, confirm: async () => false };
    const res = await runMcpCommand(["list"], { stateDir: env.stateDir, projectRoot: env.projectRoot, io });
    expect(res.exitCode).toBe(0);
    expect(err.join("")).toContain("warning: srv__clash, srv__CLASH: tool names clash");
  });

  test("daemon prints each distinct dropped-tool warning once per session", async () => {
    const env = tempEnv();
    writeConfig(env, {
      servers: { srv: { command: env.serverProg, args: [] } },
      showInFull: ["srv__clash", "srv__CLASH"],
    });
    const hash = approveServer(env, "srv");
    openDefinitionStore(env.stateDir).remember("srv", hash, {
      protocol: "legacy",
      tools: [
        { name: "clash", description: "One.", inputSchema: { type: "object" } },
        { name: "CLASH", description: "Two.", inputSchema: { type: "object" } },
      ],
      resources: [],
    });
    const provider: Provider = {
      id: "fake",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      send() {
        async function* stream(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: "ok" };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return stream();
      },
    };
    const db = openLog(join(env.stateDir, "harness.db"));
    const daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: env.stateDir, db, requireAuth: false, pollMs: 10, providerFactory: () => provider });
    const cap = captureErrors();
    let socket: Socket | null = null;
    try {
      const rpc = await connectRpc(daemon.endpoint);
      socket = rpc.socket;
      const { session } = await rpc.request<{ session: { sessionId: string } }>("sessions.create", { projectRoot: env.projectRoot, mode: "build" });
      await rpc.request("sessions.subscribe", { sessionId: session.sessionId });
      await rpc.request("prompt", { sessionId: session.sessionId, text: "turn 1" });
      await rpc.nextTurnEnd(session.sessionId);
      await rpc.request("prompt", { sessionId: session.sessionId, text: "turn 2" });
      await rpc.nextTurnEnd(session.sessionId);
      expect(cap.lines.filter((l) => l.includes("tool names clash"))).toHaveLength(1);
    } finally {
      cap.restore();
      socket?.destroy();
      await daemon.close();
      db.close();
    }
  });
});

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
  const waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; res: (m: Record<string, unknown>) => void }> = [];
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
  const request = <T,>(method: string, params: unknown): Promise<T> => {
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
    socket,
    request,
    nextTurnEnd(sessionId: string): Promise<Record<string, unknown>> {
      const pred = (p: Record<string, unknown>) =>
        p["sessionId"] === sessionId && (p["item"] as Record<string, unknown> | undefined)?.["type"] === "turn.ended";
      const idx = events.findIndex(pred);
      if (idx >= 0) return Promise.resolve(events.splice(idx, 1)[0]!);
      return new Promise((res, rej) => {
        const timer = setTimeout(() => rej(new Error("timed out waiting for turn.ended")), 15000);
        waiters.push({
          pred,
          res: (p) => {
            clearTimeout(timer);
            res(p);
          },
        });
      });
    },
  };
}
