import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { loadProgramCredential } from "../src/daemon/auth/program-credential.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { runConnectCommand } from "../src/runtime/connect-cmd.ts";
import { DaemonConnection } from "../src/runtime/mcp-serve/daemon.ts";
import { createKoichiMcpServer } from "../src/runtime/mcp-serve/tools.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import type { Provider } from "../src/providers/types.ts";

export interface Instance {
  connection: DaemonConnection;
  server: ReturnType<typeof createKoichiMcpServer>;
  client: Client;
  call(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

export interface ToolResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

export interface Harness {
  base: string;
  root: string;
  stateDir: string;
  db: ReturnType<typeof openLog>;
  daemon: Daemon;
  value(): Instance;
  openInstance(): Promise<Instance>;
  settings?(): unknown;
  cleanup(): Promise<void>;
}

export async function setupServe(
  providerFactory: () => Provider,
  program: { name?: string; args?: string[]; idleExitMs?: number } = {},
): Promise<Harness> {
  const base = mkdtempSync(join(tmpdir(), "lma-mcp-serve-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "f.txt"), "file-bytes");
  const savedKeyDir = process.env.KOICHI_KEY_DIR;
  const savedInside = process.env.KOICHI_INSIDE;
  process.env.KOICHI_KEY_DIR = keyDir;
  delete process.env.KOICHI_INSIDE;
  const db = openLog(":memory:");
  const daemon = await startDaemon({
    catalog: defaultCatalog(),
    stateDir,
    db,
    providerFactory,
    pollMs: 10,
    ...(program.idleExitMs !== undefined ? { idleExitMs: program.idleExitMs } : {}),
  });
  const name = program.name ?? "prog";
  const connected = await runConnectCommand([name, ...(program.args ?? [])], {
    stateDir,
    io: { stdout: () => {}, stderr: () => {} },
    isTTY: true,
    confirm: async () => true,
  });
  if (connected.exitCode !== 0) throw new Error(`connect failed: ${connected.exitCode}`);
  const loaded = await loadProgramCredential(stateDir, name);
  if (!loaded.ok) throw new Error(loaded.error);
  const credential = loaded.credential;
  const instances: Instance[] = [];

  async function openInstance(): Promise<Instance> {
    const connection = new DaemonConnection({
      stateDir,
      credential,
      info: { name: "test-mcp-client", version: "0", kind: "agent" },
    });
    const server = createKoichiMcpServer(connection);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0" }, { capabilities: {} });
    await client.connect(clientTransport);
    const instance: Instance = {
      connection,
      server,
      client,
      async call(toolName, args) {
        return (await client.callTool({ name: toolName, arguments: args })) as ToolResult;
      },
    };
    instances.push(instance);
    return instance;
  }

  const side = await openInstance();
  return {
    base,
    root,
    stateDir,
    db,
    daemon,
    value: () => side,
    openInstance,
    cleanup: async () => {
      for (const instance of instances.reverse()) {
        await instance.client.close().catch(() => undefined);
        await instance.server.close().catch(() => undefined);
        await instance.connection.close().catch(() => undefined);
      }
      await daemon.close().catch(() => undefined);
      db.close();
      rmSync(base, { recursive: true, force: true });
      if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
      else process.env.KOICHI_KEY_DIR = savedKeyDir;
      if (savedInside === undefined) delete process.env.KOICHI_INSIDE;
      else process.env.KOICHI_INSIDE = savedInside;
    },
  };
}

export async function errorText(p: Promise<ToolResult>): Promise<string> {
  const res = await p;
  if (!res.isError) throw new Error(`expected tool error, got: ${JSON.stringify(res.structuredContent)}`);
  return res.content?.map((c) => c.text ?? "").join("") ?? "";
}

export function data(res: ToolResult): Record<string, any> {
  if (res.isError) throw new Error(`unexpected tool error: ${res.content?.map((c) => c.text ?? "").join("")}`);
  if (!res.structuredContent) throw new Error("missing structuredContent");
  const text = res.content?.map((c) => c.text ?? "").join("") ?? "";
  if (text !== JSON.stringify(res.structuredContent)) throw new Error("text does not match structuredContent");
  return res.structuredContent;
}
