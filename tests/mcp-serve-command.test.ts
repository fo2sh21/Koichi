import { afterAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog } from "../src/core/event-log.ts";
import { markInside } from "../src/core/inside.ts";
import { readDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { readDaemonLockRecord } from "../src/daemon/lock.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { runConnectCommand } from "../src/runtime/connect-cmd.ts";
import { runMcpServeCommand } from "../src/runtime/mcp-serve/command.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { scripted } from "./scripted-provider.ts";

const CLI = fileURLToPath(new URL("../src/runtime/cli.ts", import.meta.url));
const roots: string[] = [];
const saved = {
  keyDir: process.env.KOICHI_KEY_DIR,
  inside: process.env.KOICHI_INSIDE,
  userConfig: process.env.KOICHI_USER_CONFIG,
};

afterAll(() => {
  if (saved.keyDir === undefined) delete process.env.KOICHI_KEY_DIR;
  else process.env.KOICHI_KEY_DIR = saved.keyDir;
  if (saved.inside === undefined) delete process.env.KOICHI_INSIDE;
  else process.env.KOICHI_INSIDE = saved.inside;
  if (saved.userConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = saved.userConfig;
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

function scratch(): { base: string; root: string; stateDir: string; keyDir: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-mcp-serve-cmd-"));
  roots.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir, keyDir };
}

async function prepareConnected(): Promise<{ stateDir: string; base: string; keyDir: string }> {
  const s = scratch();
  process.env.KOICHI_KEY_DIR = s.keyDir;
  delete process.env.KOICHI_INSIDE;
  process.env.KOICHI_USER_CONFIG = join(s.base, "no-config.json");
  const daemon = await startDaemon({
    catalog: defaultCatalog(),
    stateDir: s.stateDir,
    providerFactory: () => scripted([]),
    pollMs: 10,
  });
  try {
    const res = await runConnectCommand(["prog"], {
      stateDir: s.stateDir,
      io: { stdout: () => {}, stderr: () => {} },
      isTTY: true,
      confirm: async () => true,
    });
    if (res.exitCode !== 0) throw new Error("connect failed");
  } finally {
    await daemon.close();
  }
  return { stateDir: s.stateDir, base: s.base, keyDir: s.keyDir };
}

interface RawChild {
  child: ChildProcess;
  lines: string[];
  stderr: string[];
  waitForId(id: number, timeoutMs?: number): Promise<any>;
  closeStdin(): void;
  exit(): Promise<number | null>;
}

function rawChild(stateDir: string): RawChild {
  const child = spawn(process.execPath, [CLI, "mcp-serve", "--program", "prog", "--state-dir", stateDir], {
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines: string[] = [];
  const stderr: string[] = [];
  const waiting = new Map<number, (msg: any) => void>();
  let buf = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    buf += chunk;
    for (;;) {
      const idx = buf.indexOf("\n");
      if (idx < 0) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      lines.push(line);
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let msg: any;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (msg && typeof msg.id === "number" && waiting.has(msg.id)) {
        const resolve = waiting.get(msg.id)!;
        waiting.delete(msg.id);
        resolve(msg);
      }
    }
  });
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => stderr.push(chunk));
  const waitForId = (id: number, timeoutMs = 10000): Promise<any> => {
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg && msg.id === id) return Promise.resolve(msg);
      } catch {}
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`timed out waiting for response ${id}; stdout=${JSON.stringify(lines)}`));
      }, timeoutMs);
      waiting.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };
  return {
    child,
    lines,
    stderr,
    waitForId,
    closeStdin: () => child.stdin?.end(),
    exit: () =>
      new Promise((resolve) => {
        if (child.exitCode !== null) resolve(child.exitCode);
        else child.once("exit", (code) => resolve(code));
      }),
  };
}

async function handshakeAndList(raw: RawChild): Promise<any[]> {
  raw.child.stdin?.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw-test", version: "0" } },
    })}\n`,
  );
  const init = await raw.waitForId(1);
  expect(init.result).toBeDefined();
  raw.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
  raw.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
  const listed = await raw.waitForId(2);
  return listed.result.tools as any[];
}

function expectOnlyProtocolLines(raw: RawChild): void {
  for (const line of raw.lines) {
    expect(line.trim().length).toBeGreaterThan(0);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed["jsonrpc"]).toBe("2.0");
  }
}

async function waitUntil(fn: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("koichi mcp-serve command", () => {
  test("refuses inside a Koichi run with an error on stderr and empty stdout", async () => {
    const s = scratch();
    process.env.KOICHI_KEY_DIR = s.keyDir;
    delete process.env.KOICHI_INSIDE;
    markInside(s.stateDir);
    const err: string[] = [];
    try {
      const res = await runMcpServeCommand(["--program", "missing"], {
        stateDir: s.stateDir,
        io: { stderr: (d) => err.push(d) },
      });
      expect(res.exitCode).toBe(3);
      expect(err.join("")).toContain("already running inside this state folder");
    } finally {
      delete process.env.KOICHI_INSIDE;
    }
  });

  test("missing program and unknown arguments fail with stderr text", async () => {
    const s = scratch();
    process.env.KOICHI_KEY_DIR = s.keyDir;
    delete process.env.KOICHI_INSIDE;
    const err: string[] = [];
    const missing = await runMcpServeCommand([], { stateDir: s.stateDir, io: { stderr: (d) => err.push(d) } });
    expect(missing.exitCode).toBe(3);
    expect(err.join("")).toContain("usage:");
    const err2: string[] = [];
    const unknown = await runMcpServeCommand(["--program", "nope", "--state-dir", s.stateDir], {
      stateDir: s.stateDir,
      io: { stderr: (d) => err2.push(d) },
    });
    expect(unknown.exitCode).toBe(3);
    expect(err2.join("")).toContain("koichi connect nope");
  });

  test("the real command speaks only protocol on stdout and exits when stdin closes", async () => {
    const s = scratch();
    process.env.KOICHI_KEY_DIR = s.keyDir;
    delete process.env.KOICHI_INSIDE;
    process.env.KOICHI_USER_CONFIG = join(s.base, "no-config.json");
    const db = openLog(":memory:");
    const daemon = await startDaemon({
      catalog: defaultCatalog(),
      stateDir: s.stateDir,
      db,
      providerFactory: () => scripted([]),
      pollMs: 10,
    });
    let raw: RawChild | null = null;
    try {
      const connected = await runConnectCommand(["prog"], {
        stateDir: s.stateDir,
        io: { stdout: () => {}, stderr: () => {} },
        isTTY: true,
        confirm: async () => true,
      });
      if (connected.exitCode !== 0) throw new Error("connect failed");
      raw = rawChild(s.stateDir);
      const tools = await handshakeAndList(raw);
      expect(tools).toHaveLength(9);
      raw.child.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_sessions", arguments: {} } })}\n`,
      );
      const called = await raw.waitForId(3);
      expect(called.result.isError).not.toBe(true);
      expect(Array.isArray(called.result.structuredContent.sessions)).toBe(true);
      expectOnlyProtocolLines(raw);
      raw.closeStdin();
      const code = await raw.exit();
      expect(code).toBe(0);
      expectOnlyProtocolLines(raw);
    } finally {
      raw?.child.kill();
      await daemon.close();
      db.close();
    }
  });

  test("the real command also serves the new protocol revision", async () => {
    const prepared = await prepareConnected();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, "mcp-serve", "--program", "prog", "--state-dir", prepared.stateDir],
      env: { ...process.env } as Record<string, string>,
      stderr: "pipe",
    });
    const client = new Client(
      { name: "modern-test", version: "0" },
      { capabilities: {}, versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(9);
      const called = await client.callTool({ name: "list_sessions", arguments: {} });
      expect(called.isError).not.toBe(true);
      expect(Array.isArray((called.structuredContent as any).sessions)).toBe(true);
    } finally {
      await client.close().catch(() => undefined);
      const found = readDaemonLockRecord(prepared.stateDir);
      if (found && typeof found.record.pid === "number") {
        try {
          process.kill(found.record.pid);
        } catch {}
        await waitUntil(() => readDaemonEndpoint(prepared.stateDir) === null, 5000).catch(() => undefined);
      }
    }
  });

  test("the real command starts a daemon on the first tool call without writing to stdout", async () => {
    const prepared = await prepareConnected();
    expect(readDaemonEndpoint(prepared.stateDir)).toBeNull();
    let raw: RawChild | null = null;
    try {
      raw = rawChild(prepared.stateDir);
      const tools = await handshakeAndList(raw);
      expect(tools).toHaveLength(9);
      raw.child.stdin?.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_sessions", arguments: {} } })}\n`,
      );
      const called = await raw.waitForId(3);
      expect(called.result.isError).not.toBe(true);
      expect(Array.isArray(called.result.structuredContent.sessions)).toBe(true);
      expectOnlyProtocolLines(raw);
      raw.closeStdin();
      const code = await raw.exit();
      expect(code).toBe(0);
      expectOnlyProtocolLines(raw);
    } finally {
      raw?.child.kill();
      const found = readDaemonLockRecord(prepared.stateDir);
      if (found && typeof found.record.pid === "number") {
        try {
          process.kill(found.record.pid);
        } catch {}
        await waitUntil(() => readDaemonEndpoint(prepared.stateDir) === null, 5000).catch(() => undefined);
      }
    }
  });
});
