import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { createCheckpoint, rollbackToCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, readRun, startRun, sweepOrphans } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { restoreSessionToCheckpoint } from "../src/core/store/user-restore.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { mcpOutsideItemsForState, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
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
  const pidFile = join(root, "server.pid");
  const childPidFile = join(root, "children.pid");
  const toolsFile = join(root, "tools.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  process.env[USER_CONFIG_ENV] = userPath;
  const tag = prefix.replace(/[^A-Za-z0-9]/g, "_").toUpperCase();
  const toolsEnv = `H2_TOOLS_${tag}`;
  const logEnv = `H2_LOG_${tag}`;
  const pidEnv = `H2_PID_${tag}`;
  const childPidEnv = `H2_CPID_${tag}`;
  setTempEnvVar(toolsEnv, toolsFile);
  setTempEnvVar(logEnv, logFile);
  setTempEnvVar(pidEnv, pidFile);
  setTempEnvVar(childPidEnv, childPidFile);
  return { root, stateDir, projectRoot, userPath, logFile, pidFile, childPidFile, toolsFile, toolsEnv, logEnv, pidEnv, childPidEnv };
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

async function waitDead(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isAlive(pid);
}

function readPids(file: string): number[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(Number)
    .filter((n) => Number.isInteger(n) && n > 0);
}

function readLoggedCalls(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((msg) => msg["method"] === "tools/call");
}

function waitForLoggedCall(logFile: string, timeoutMs = 6000): Promise<void> {
  return new Promise((res, rej) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (readLoggedCalls(logFile).length > 0) return res();
      if (Date.now() >= deadline) return rej(new Error("timed out waiting for tools/call in server log"));
      setTimeout(tick, 30);
    };
    tick();
  });
}

function toolResultTexts(db: ReturnType<typeof openLog>, runId: string): string[] {
  const rows = projectedTranscript(db, runId).filter((r) => r.item_kind === "tool_result");
  return rows.map((r) => {
    const item = loadTranscriptItem(db, r.blob_ref);
    return item.kind === "tool_result" ? item.content : "";
  });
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
  socket.on("data", (chunk: Buffer) => {
    for (const decoded of decoder.push(chunk)) {
      if (!decoded.ok) continue;
      const msg = decoded.message as Record<string, unknown>;
      if (typeof msg["id"] === "number" && replies.has(msg["id"])) {
        const entry = replies.get(msg["id"])!;
        replies.delete(msg["id"]);
        if (msg["error"]) entry.rej(new Error(JSON.stringify(msg["error"])));
        else entry.res(msg["result"]);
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
  return { request, close: () => socket.destroy() };
}

function setupServer(env: ReturnType<typeof tempEnv>, extraArgs: string[] = [], callTimeoutMs?: number) {
  writeJson(env.toolsFile, [
    {
      name: "act",
      description: "Perform an action.",
      inputSchema: {
        type: "object",
        properties: { behavior: { type: "string" }, note: { type: "string" } },
      },
    },
  ]);
  writeJson(env.userPath, {
    mcp: {
      servers: {
        demo: {
          command: process.execPath,
          args: [FIXTURE, ...extraArgs],
          env: {
            MCP_FIXTURE_TOOLS_FILE: `\${${env.toolsEnv}}`,
            MCP_FIXTURE_LOG: `\${${env.logEnv}}`,
            MCP_FIXTURE_PID_FILE: `\${${env.pidEnv}}`,
            MCP_FIXTURE_CHILD_PID_FILE: `\${${env.childPidEnv}}`,
          },
        },
      },
    },
  });
  const approvals = new OutsideApprovals(env.stateDir);
  for (const item of mcpOutsideItemsForState(env.stateDir, env.projectRoot)) {
    approvals.approve(item, inspectItem(item, { projectRoot: env.projectRoot }), HUMAN_ADMIN);
  }
  const mcp = openMcpSetForProject({
    stateDir: env.stateDir,
    projectRoot: env.projectRoot,
    ...(callTimeoutMs !== undefined ? { clientLimits: { callTimeoutMs, noNewsTimeoutMs: callTimeoutMs } } : {}),
  })!;
  const catalog = defaultCatalog();
  const registry = catalog.withMcp(catalog.base, mcp);
  return { mcp, registry };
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

describe("lost, hanging, stopped, crashed, and restore proofs", () => {
  test("server dying mid-call leaves no process, logs 1 request, records unconfirmed_effect, warns model", async () => {
    const env = tempEnv("koichi-h2-lost-die-");
    const { mcp, registry } = setupServer(env, ["--spawn-child"]);
    const db = openLog(join(env.root, "runs.db"));
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] }),
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__act", arguments: { behavior: "die", note: "once" } } }] }),
        stubTurn({ text: "I will check before retrying.", finish: "stop" }),
      ]);
      const out = await runGraph(
        db,
        "r-die",
        buildReActGraph({
          id: "h2-die",
          tier: "auto",
          prompt: "Run act.",
          planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
        }),
        { mode: "build", projectRoot: env.projectRoot, stateDir: env.stateDir, provider, registry, mcp },
      );

      expect(readLoggedCalls(env.logFile)).toHaveLength(1);
      const unc = out.events.filter((e) => e.kind === "unconfirmed_effect");
      expect(unc).toHaveLength(1);
      expect(JSON.parse(unc[0]!.payload).reason).toBe("mcp_connection_lost");
      expect(toolResultTexts(db, "r-die").join("\n").toLowerCase()).toContain("this may have happened; check before doing it again");
      expect(JSON.stringify(provider.requests[2]!.body).toLowerCase()).toContain("this may have happened; check before doing it again");

      const serverPids = readPids(env.pidFile);
      const childPids = readPids(env.childPidFile);
      expect(serverPids.length).toBeGreaterThan(0);
      expect(childPids.length).toBeGreaterThan(0);
      for (const pid of [...serverPids, ...childPids]) {
        expect(await waitDead(pid)).toBe(true);
      }
    } finally {
      await mcp.close();
      db.close();
    }
  }, 15000);

  test("server hanging mid-call is killed with its child, logs 1 request, records unconfirmed_effect", async () => {
    const env = tempEnv("koichi-h2-lost-hang-");
    const { mcp, registry } = setupServer(env, [], 400);
    const db = openLog(join(env.root, "runs.db"));
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] }),
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__act", arguments: { behavior: "spawn-and-hang" } } }] }),
        stubTurn({ text: "Stopped after timeout.", finish: "stop" }),
      ]);
      const out = await runGraph(
        db,
        "r-hang",
        buildReActGraph({
          id: "h2-hang",
          tier: "auto",
          prompt: "Run act.",
          planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
        }),
        { mode: "build", projectRoot: env.projectRoot, stateDir: env.stateDir, provider, registry, mcp, inactivityWatchdogMs: 1500 },
      );

      expect(readLoggedCalls(env.logFile)).toHaveLength(1);
      expect(out.events.some((e) => e.kind === "unconfirmed_effect")).toBe(true);
      expect(toolResultTexts(db, "r-hang").join("\n").toLowerCase()).toContain("this may have happened; check before doing it again");

      const serverPids = readPids(env.pidFile);
      const childPids = readPids(env.childPidFile);
      expect(serverPids.length).toBeGreaterThan(0);
      expect(childPids.length).toBeGreaterThan(0);
      await mcp.close();
      for (const pid of [...serverPids, ...childPids]) {
        expect(await waitDead(pid)).toBe(true);
      }
    } finally {
      await mcp.close();
      db.close();
    }
  }, 15000);

  test("stopping daemon mid-call kills server and helper child and logs at most 1 request", async () => {
    const env = tempEnv("koichi-h2-lost-daemon-");
    setupServer(env, ["--spawn-child"]);

    let step = 0;
    const provider: Provider = {
      id: "fake",
      capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
      send(req) {
        if (req.toolNames.length === 0) {
          async function* checkStream(): AsyncIterable<StreamEvent> {
            yield { type: "text", delta: JSON.stringify({ results: [] }) };
            yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
            yield { type: "finish", reason: "stop" };
          }
          return checkStream();
        }
        const cur = step++;
        async function* stream(): AsyncIterable<StreamEvent> {
          if (cur === 0) {
            yield { type: "tool_call", index: 0, id: "ds-1", name: MCP_SEARCH_TOOL, args: { server: "demo" } };
            yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
            yield { type: "finish", reason: "tool_calls" };
            return;
          }
          if (cur === 1) {
            yield { type: "tool_call", index: 0, id: "dc-1", name: MCP_CALL_TOOL, args: { tool: "demo__act", arguments: { behavior: "never-answer" } } };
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

    const db = openLog(join(env.stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir: env.stateDir,
      db,
      requireAuth: false,
      pollMs: 10,
      outsideItems: (p) => mcpOutsideItemsForState(env.stateDir, p),
      providerFactory: () => provider,
    });
    const rpc = await connectRpc(daemon.endpoint);
    try {
      const { session } = await rpc.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: env.projectRoot,
        mode: "auto",
      });
      await rpc.request("prompt", { sessionId: session.sessionId, text: "hang mid call" });
      await waitForLoggedCall(env.logFile);

      const serverPids = readPids(env.pidFile);
      const childPids = readPids(env.childPidFile);
      expect(serverPids.length).toBeGreaterThan(0);
      expect(childPids.length).toBeGreaterThan(0);
      expect(isAlive(serverPids[0]!)).toBe(true);

      rpc.close();
      await daemon.close();

      expect(readLoggedCalls(env.logFile)).toHaveLength(1);
      for (const pid of [...serverPids, ...childPids]) {
        expect(await waitDead(pid)).toBe(true);
      }
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }
  }, 15000);

  test("resume after crash refuses to resend, and restore lists MCP call as not undoable", async () => {
    const env = tempEnv("koichi-h2-lost-restore-");
    const { mcp, registry } = setupServer(env);
    const db = openLog(join(env.root, "runs.db"));
    try {
      // Discover tool so mcp.lookup("demo__act") is populated.
      await mcp.search({ server: "demo" }, { sessionId: "s-init", projectRoot: env.projectRoot, mayStart: true, acceptClean: false });
      expect(readLoggedCalls(env.logFile)).toHaveLength(0);

      // Simulate crash between tool.approved and tool.result.
      startRun(db, "r-crash", { tier: "direct" });
      const prop = appendEvent(
        db,
        "r-crash",
        "tool.proposed",
        { nodeId: "loop-1", tool: "demo__act", args: { note: "once" } },
        { actor: "model" },
      );
      appendEvent(
        db,
        "r-crash",
        "tool.approved",
        {
          nodeId: "loop-1",
          proposalId: prop.id,
          tool: "demo__act",
          tier: "opaque",
          effectClass: "opaque",
          reversibility: "irreversible",
          args: { note: "once" },
        },
        { parentId: prop.id, actor: "kernel" },
      );

      sweepOrphans(db, "r-next", { stateDir: env.stateDir });
      const unc = readRun(db, "r-crash").filter((e) => e.kind === "unconfirmed_effect");
      expect(unc).toHaveLength(1);
      expect(JSON.parse(unc[0]!.payload).reason).toBe("orphan_sweep_in_flight_mutation");

      let err: Error | undefined;
      try {
        await resumeGraph(db, "r-crash", {
          mode: "build",
          projectRoot: env.projectRoot,
          stateDir: env.stateDir,
          registry,
          mcp,
        });
      } catch (e) {
        err = e as Error;
      }
      expect(err?.message).toContain("interrupted");
      expect(readLoggedCalls(env.logFile)).toHaveLength(0);

      // Restore must treat both a known MCP tool call and an unknown tool logged as "read" as not undoable.
      startRun(db, "ses");
      startRun(db, "t1");
      db.exec("INSERT INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', 't1', 1)");
      writeFileSync(join(env.projectRoot, "a.txt"), "v0");
      const base = defaultCatalog().base;
      const ckpt = createCheckpoint(db, "t1", { registry: base, label: "c0", projectRoot: env.projectRoot, stateDir: env.stateDir });
      appendEvent(
        db,
        "t1",
        "tool.result",
        { tool: "demo__act", ok: true, effectClass: "opaque", reversibility: "irreversible", output: "done" },
        { actor: "tool" },
      );
      appendEvent(
        db,
        "t1",
        "tool.result",
        { tool: "old__vanished_tool", ok: true, effectClass: "read", output: "pretend read" },
        { actor: "tool" },
      );

      const rb = await rollbackToCheckpoint(db, "t1", ckpt.checkpointId, { registry, projectRoot: env.projectRoot, stateDir: env.stateDir });
      expect(rb.ok).toBe(false);
      expect(rb.reason).toContain("irreversible");

      const restored = await restoreSessionToCheckpoint(db, "ses", ckpt.checkpointId, {
        registry: base,
        projectRoot: env.projectRoot,
        stateDir: env.stateDir,
      });
      expect(restored?.ok).toBe(true);
      expect(restored?.flags?.map((f) => ({ kind: f.kind, tool: f.tool }))).toEqual([
        { kind: "opaque", tool: "demo__act" },
        { kind: "irreversible", tool: "demo__act" },
        { kind: "irreversible", tool: "old__vanished_tool" },
      ]);
    } finally {
      await mcp.close();
      db.close();
    }
  });
});
