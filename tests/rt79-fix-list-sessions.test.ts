import { afterEach, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectLocal } from "../src/client/index.ts";
import { openLog } from "../src/core/event-log.ts";
import { loadProgramCredential } from "../src/daemon/auth/program-credential.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { runConnectCommand } from "../src/runtime/connect-cmd.ts";
import { DaemonConnection } from "../src/runtime/mcp-serve/daemon.ts";
import { listSessions } from "../src/runtime/mcp-serve/session-tools.ts";
import { createKoichiMcpServer } from "../src/runtime/mcp-serve/tools.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import * as pathsModule from "../src/tools/paths.ts";
import { scripted } from "./scripted-provider.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const final = { finalAnswer: "done", stopReason: "completed" as const, tokensIn: 1, tokensOut: 1 };

async function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-list-"));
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
  const human = await connectLocal({ stateDir }, { name: "human-test", version: "0", kind: "human" });
  cleanups.push(() => human.close().catch(() => undefined));
  const create = async (projectRoot: string) =>
    (
      await human.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot,
        mode: "build",
        attended: true,
      })
    ).session.sessionId;
  return {
    base,
    root,
    other,
    stateDir,
    human,
    create,
    call: (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }),
  };
}

function shortPath(path: string): string {
  const res = spawnSync("cmd.exe", ["/d", "/c", `for %I in ("${path}") do @echo %~sI`], {
    encoding: "utf8",
    windowsVerbatimArguments: true,
  });
  return (res.stdout ?? "").trim();
}

function ids(res: { structuredContent?: { sessions?: { sessionId: string }[] } }): string[] {
  return (res.structuredContent?.sessions ?? []).map((s) => s.sessionId);
}

test("list_sessions with projectRoot given as a link or 8.3 name finds the folder", async () => {
  const s = await setup();
  const id = await s.create(s.root);
  const plain = (await s.call("list_sessions", { projectRoot: s.root })) as Parameters<typeof ids>[0];
  expect(ids(plain)).toContain(id);

  const short = shortPath(s.root);
  if (short && short.toLowerCase() !== s.root.toLowerCase()) {
    const viaShort = (await s.call("list_sessions", { projectRoot: short })) as Parameters<typeof ids>[0];
    expect(ids(viaShort)).toContain(id);
  }

  const link = join(s.base, "proj-link");
  symlinkSync(s.root, link, "junction");
  const viaLink = (await s.call("list_sessions", { projectRoot: link })) as Parameters<typeof ids>[0];
  expect(ids(viaLink)).toContain(id);
});

test("list_sessions misses no session when activity changes while paging", async () => {
  const s = await setup();
  const target = await s.create(s.root);
  for (let i = 0; i < 250; i++) await s.create(s.other);
  const timer = setTimeout(() => {
    void s.human.request("sessions.rename", { sessionId: target, title: "bumped" }).catch(() => undefined);
  }, 5);
  const res = (await s.call("list_sessions", { limit: 1 })) as Parameters<typeof ids>[0];
  clearTimeout(timer);
  expect(ids(res)).toContain(target);
});

test("projectRoot filter fills the page before the limit and pages only matches", async () => {
  const s = await setup();
  const mine: string[] = [];
  for (let i = 0; i < 5; i++) {
    mine.push(await s.create(s.root));
    await s.create(s.other);
  }
  const wanted = [...mine].reverse();

  const page1 = await s.human.request<{ sessions: { sessionId: string }[]; next?: string }>("sessions.list", {
    projectRoot: s.root,
    limit: 2,
  });
  expect(page1.sessions.map((x) => x.sessionId)).toEqual(wanted.slice(0, 2));
  expect(page1.next).toBeDefined();

  const page2 = await s.human.request<{ sessions: { sessionId: string }[]; next?: string }>("sessions.list", {
    projectRoot: s.root,
    limit: 2,
    before: page1.next!,
  });
  expect(page2.sessions.map((x) => x.sessionId)).toEqual(wanted.slice(2, 4));
  expect(page2.next).toBeDefined();

  const page3 = await s.human.request<{ sessions: { sessionId: string }[]; next?: string }>("sessions.list", {
    projectRoot: s.root,
    limit: 2,
    before: page2.next!,
  });
  expect(page3.sessions.map((x) => x.sessionId)).toEqual(wanted.slice(4));
  expect(page3.next).toBeUndefined();

  const viaTool = (await s.call("list_sessions", { projectRoot: s.root, limit: 2 })) as Parameters<typeof ids>[0];
  expect(ids(viaTool)).toEqual(wanted.slice(0, 2));
});

test("projectRoot paging with the filter keeps a session whose activity changes between pages", async () => {
  const s = await setup();
  const created: string[] = [];
  for (let i = 0; i < 4; i++) created.push(await s.create(s.root));
  const page1 = await s.human.request<{ sessions: { sessionId: string }[]; next?: string }>("sessions.list", {
    projectRoot: s.root,
    limit: 2,
  });
  expect(page1.sessions.map((x) => x.sessionId)).toEqual([created[3], created[2]]);
  expect(page1.next).toBeDefined();
  await s.human.request("sessions.rename", { sessionId: created[1]!, title: "bumped" });
  const page2 = await s.human.request<{ sessions: { sessionId: string }[]; next?: string }>("sessions.list", {
    projectRoot: s.root,
    limit: 2,
    before: page1.next!,
  });
  const got = page2.sessions.map((x) => x.sessionId);
  expect(got).toContain(created[1]);
  expect(got).toContain(created[0]);
  expect(page2.next).toBeUndefined();
});

test("list_sessions with a projectRoot outside the program's projects is refused", async () => {
  const s = await setup();
  const res = (await s.call("list_sessions", { projectRoot: s.other })) as {
    isError?: boolean;
    content?: { text?: string }[];
  };
  expect(res.isError).toBe(true);
  expect(res.content?.[0]?.text ?? "").toContain(`project root ${s.other} is outside this client's projects`);
});

test("list_sessions resolves a relative projectRoot before sending it", async () => {
  const seen: { method: string; params: Record<string, unknown> }[] = [];
  const connection = {
    async request(method: string, params: Record<string, unknown>) {
      seen.push({ method, params });
      return { sessions: [] };
    },
  } as unknown as DaemonConnection;
  await listSessions(connection, { projectRoot: "." });
  expect(seen).toHaveLength(1);
  expect(seen[0]!.method).toBe("sessions.list");
  expect(seen[0]!.params.projectRoot).toBe(resolve("."));
});

test("sessions.list canonicalizes the wanted folder and each distinct row folder once", async () => {
  const s = await setup();
  for (let i = 0; i < 3; i++) await s.create(s.root);
  for (let i = 0; i < 2; i++) await s.create(s.other);
  const original = pathsModule.rootRealOf;
  let calls = 0;
  const spy = spyOn(pathsModule, "rootRealOf").mockImplementation((path: string) => {
    calls++;
    return original(path);
  });
  try {
    const res = await s.human.request<{ sessions: { sessionId: string }[] }>("sessions.list", {
      projectRoot: s.root,
    });
    expect(res.sessions).toHaveLength(3);
    expect(calls).toBeLessThanOrEqual(3);
  } finally {
    spy.mockRestore();
  }
});
