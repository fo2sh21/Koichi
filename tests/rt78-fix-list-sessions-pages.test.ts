import { afterEach, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { loadProgramCredential } from "../src/daemon/auth/program-credential.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { runConnectCommand } from "../src/runtime/connect-cmd.ts";
import { DaemonConnection } from "../src/runtime/mcp-serve/daemon.ts";
import { createKoichiMcpServer } from "../src/runtime/mcp-serve/tools.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { scripted } from "./scripted-provider.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const final = { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };

async function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt78-list-sessions-"));
  const root = join(base, "proj");
  const other = join(base, "other");
  const stateDir = join(base, "state");
  const keyDir = join(base, "keys");
  mkdirSync(root, { recursive: true });
  mkdirSync(other, { recursive: true });
  const savedKeyDir = process.env.KOICHI_KEY_DIR;
  const savedInside = process.env.KOICHI_INSIDE;
  process.env.KOICHI_KEY_DIR = keyDir;
  delete process.env.KOICHI_INSIDE;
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
  return {
    root,
    other,
    stateDir,
    call: (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }),
  };
}

test("list_sessions pages past other folders for a folder-limited program without projectRoot", async () => {
  const s = await setup();
  const human = await connectLocal({ stateDir: s.stateDir }, { name: "human-test", version: "0", kind: "human" });
  cleanups.push(() => human.close().catch(() => undefined));
  const mine = await human.request<{ session: { sessionId: string } }>("sessions.create", {
    projectRoot: s.root,
    mode: "build",
    attended: true,
  });
  for (let i = 0; i < 8; i++) {
    await human.request("sessions.create", {
      projectRoot: s.other,
      mode: "build",
      attended: true,
    });
  }
  const res = (await s.call("list_sessions", { limit: 5 })) as {
    isError?: boolean;
    structuredContent?: { sessions?: { sessionId: string }[] };
  };
  expect(res.isError).not.toBe(true);
  const listed = res.structuredContent?.sessions ?? [];
  expect(listed.map((x) => x.sessionId)).toContain(mine.session.sessionId);
});
