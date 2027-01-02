import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { openLog } from "../src/core/event-log.ts";
import { loadProgramCredential } from "../src/daemon/auth/program-credential.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { runConnectCommand } from "../src/runtime/connect-cmd.ts";
import { DaemonConnection } from "../src/runtime/mcp-serve/daemon.ts";
import { createKoichiMcpServer } from "../src/runtime/mcp-serve/tools.ts";
import { trustCliProject } from "../src/runtime/operator-setup.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { scripted } from "./scripted-provider.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const final = { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };

async function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt78-models-access-"));
  const root = join(base, "proj");
  const other = join(base, "other");
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  mkdirSync(root, { recursive: true });
  mkdirSync(other, { recursive: true });
  const savedKeyDir = process.env.KOICHI_KEY_DIR;
  const savedInside = process.env.KOICHI_INSIDE;
  const savedUserConfig = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_KEY_DIR = keyDir;
  delete process.env.KOICHI_INSIDE;
  process.env.KOICHI_USER_CONFIG = join(base, "no-user-config.json");
  trustFolder(stateDir, root);
  for (const [dir, model] of [
    [root, "allowed-model-xyz"],
    [other, "hidden-model-xyz"],
  ] as const) {
    mkdirSync(join(dir, ".koichi"), { recursive: true });
    writeFileSync(
      join(dir, ".koichi", "config.json"),
      JSON.stringify({ provider: "deepseek", providers: { deepseek: { model } } }),
      "utf8",
    );
    trustCliProject(stateDir, dir);
  }
  const db = openLog(":memory:");
  const daemon = await startDaemon({
    catalog: defaultCatalog(),
    stateDir,
    db,
    pollMs: 10,
    providerFactory: () => scripted([final]),
  });
  cleanups.push(async () => {
    await daemon.close().catch(() => undefined);
    db.close();
    if (savedKeyDir === undefined) delete process.env.KOICHI_KEY_DIR;
    else process.env.KOICHI_KEY_DIR = savedKeyDir;
    if (savedInside === undefined) delete process.env.KOICHI_INSIDE;
    else process.env.KOICHI_INSIDE = savedInside;
    if (savedUserConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = savedUserConfig;
    rmSync(base, { recursive: true, force: true });
  });
  const connected = await runConnectCommand(["prog", "--projects", root], {
    stateDir,
    io: { stdout: () => {}, stderr: () => {} },
    isTTY: true,
    confirm: async () => true,
  });
  if (connected.exitCode !== 0) throw new Error("connect failed");
  const loaded = await loadProgramCredential(stateDir, "prog");
  if (!loaded.ok) throw new Error(loaded.error);
  const connection = new DaemonConnection({
    stateDir,
    credential: loaded.credential,
    info: { name: "prog-mcp", version: "0", kind: "agent" },
  });
  const server = createKoichiMcpServer(connection);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0" }, { capabilities: {} });
  await client.connect(clientTransport);
  cleanups.push(async () => {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await connection.close().catch(() => undefined);
  });
  const call = (args: Record<string, unknown>) =>
    client.callTool({ name: "settings", arguments: { action: "models.list", ...args } }) as Promise<{
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content?: { text?: string }[];
    }>;
  return { root, other, call };
}

test("models.list refuses a folder outside the program's allowed projects", async () => {
  const s = await setup();
  const res = await s.call({ projectRoot: s.other });
  expect(res.isError).toBe(true);
  expect(JSON.stringify(res)).not.toContain("hidden-model-xyz");
});

test("models.list without a folder uses the first allowed project for a limited client", async () => {
  const s = await setup();
  const res = await s.call({});
  expect(res.isError).not.toBe(true);
  const text = JSON.stringify(res.structuredContent);
  expect(text).toContain("allowed-model-xyz");
  expect(text).not.toContain("hidden-model-xyz");
});
