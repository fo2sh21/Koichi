import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilePrefix } from "../src/context/compiler.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { createLineDecoder, encodeMessage } from "../src/protocol/framing.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { resolveGraphRunSetup } from "../src/runtime/graph-run.ts";
import { runMcpCommand } from "../src/runtime/mcp-command.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];

function tempEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(root);
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const userPath = join(root, "config.json");
  mkdirSync(projectRoot, { recursive: true });
  process.env[USER_CONFIG_ENV] = userPath;
  return { root, stateDir, projectRoot, userPath };
}

function fakeProvider(seenTools?: string[][]): Provider {
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send(req) {
      seenTools?.push([...req.toolNames]);
      async function* stream(): AsyncIterable<StreamEvent> {
        yield { type: "text", delta: "ok" };
        yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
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
        const timer = setTimeout(() => rej(new Error("timed out waiting for turn.ended")), 10000);
        waiters.push({ pred, res: (p) => { clearTimeout(timer); res(p); } });
      });
    },
    close: () => socket.destroy(),
  };
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("no MCP servers baseline proof", () => {
  test("CLI, daemon, and koichi mcp list keep prompt and registry version byte-identical and leave user files untouched", async () => {
    const env = tempEnv("koichi-h2-baseline-");
    const originalConfig = JSON.stringify({ provider: "none" }, null, 2) + "\n";
    writeFileSync(env.userPath, originalConfig);
    const catalog = defaultCatalog();
    const expectedPrefix = compilePrefix(catalog.base);
    const expectedVersion = catalog.base.version;

    // 1. CLI resolveGraphRunSetup
    const setup = resolveGraphRunSetup({
      catalog,
      mode: "build",
      projectRoot: env.projectRoot,
      stateDir: env.stateDir,
      providerFactory: () => fakeProvider(),
    });
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(setup.execOpts.mcp).toBeUndefined();
    expect(setup.execOpts.registry!.version).toBe(expectedVersion);
    expect(compilePrefix(setup.execOpts.registry!)).toBe(expectedPrefix);
    expect(setup.execOpts.registry!.tools.has("mcp_search")).toBe(false);
    expect(setup.execOpts.registry!.tools.has("mcp_call")).toBe(false);
    expect(existsSync(join(env.stateDir, "mcp"))).toBe(false);
    expect(existsSync(env.stateDir)).toBe(false);

    // 2. withMcp(base, undefined) returns base unchanged
    expect(catalog.withMcp(catalog.base, undefined)).toBe(catalog.base);

    // 3. koichi mcp list creates nothing
    const outChunks: string[] = [];
    const listRes = await runMcpCommand(["list"], {
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      io: {
        stdout: (d) => outChunks.push(d),
        stderr: () => {},
        interactive: false,
        confirm: async () => false,
      },
    });
    expect(listRes.exitCode).toBe(0);
    expect(existsSync(env.stateDir)).toBe(false);

    // 4. Daemon session turn
    mkdirSync(env.stateDir, { recursive: true });
    const seenTools: string[][] = [];
    const db = openLog(join(env.stateDir, "harness.db"));
    const daemon = await startDaemon({
      catalog,
      stateDir: env.stateDir,
      db,
      requireAuth: false,
      pollMs: 10,
      providerFactory: () => fakeProvider(seenTools),
    });
    const rpc = await connectRpc(daemon.endpoint);
    try {
      const { session } = await rpc.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: env.projectRoot,
        mode: "build",
      });
      await rpc.request("sessions.subscribe", { sessionId: session.sessionId });
      await rpc.request("prompt", { sessionId: session.sessionId, text: "hello" });
      await rpc.nextTurnEnd(session.sessionId);

      const rec = daemon.sessions.get(session.sessionId)!;
      expect(rec.mcp).toBeUndefined();
      expect(rec.registry!.version).toBe(expectedVersion);
      expect(compilePrefix(rec.registry!)).toBe(expectedPrefix);
      expect(seenTools[0]).not.toContain("mcp_search");
      expect(seenTools[0]).not.toContain("mcp_call");
      expect(existsSync(join(env.stateDir, "mcp"))).toBe(false);
    } finally {
      rpc.close();
      await daemon.close();
      db.close();
    }

    // 5. User config file bytes are completely untouched and no extra project files created.
    expect(readFileSync(env.userPath, "utf8")).toBe(originalConfig);
    expect(existsSync(join(env.projectRoot, ".koichi"))).toBe(false);
  });
});
