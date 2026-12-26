import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectLocal, type DaemonClient } from "../src/client/index.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { isPidAlive } from "../src/core/state-dir.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { mcpOutsideItemsForState } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

setDefaultTimeout(120_000);

const FIXTURE = resolve(import.meta.dir, "fixtures", "mcp", "server.mjs");
const HUMAN_ADMIN: Approver = { clientId: "human-1", name: "owner", kind: "human", scopes: ["admin"] };
const INFO = { name: "test", version: "0", kind: "human" } as const;
const dirs: string[] = [];
const pidsToKill: number[] = [];
const clients: DaemonClient[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];
const prevSkillsHome = process.env["KOICHI_SKILLS_HOME"];

function tempEnv(prefix: string) {
  delete process.env[USER_CONFIG_ENV];
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  const root = join(dir, "proj");
  const stateDir = join(dir, "state");
  const skillsHome = join(dir, "skills");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(skillsHome, { recursive: true });
  process.env["KOICHI_SKILLS_HOME"] = skillsHome;
  const userConfig = join(dir, "config.json");
  process.env[USER_CONFIG_ENV] = userConfig;
  return { dir, root, stateDir, userConfig };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function configureAndApprove(
  stateDir: string,
  root: string,
  userConfig: string,
  name: string,
  env: Record<string, string>,
  args: string[] = [],
): void {
  writeJson(userConfig, {
    mcp: { servers: { [name]: { command: process.execPath, args: [FIXTURE, ...args], env } } },
  });
  const item = mcpOutsideItemsForState(stateDir, root)[0]!;
  const approvals = new OutsideApprovals(stateDir);
  approvals.approve(item, inspectItem(item, { projectRoot: root }), HUMAN_ADMIN);
}

function configureManyAndApprove(
  stateDir: string,
  root: string,
  userConfig: string,
  servers: Record<string, { args: string[]; env?: Record<string, string> }>,
): void {
  const configServers: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(servers)) {
    configServers[name] = {
      command: process.execPath,
      args: [FIXTURE, ...spec.args],
      ...(spec.env ? { env: spec.env } : {}),
    };
  }
  writeJson(userConfig, { mcp: { servers: configServers } });
  const approvals = new OutsideApprovals(stateDir);
  for (const item of mcpOutsideItemsForState(stateDir, root)) {
    approvals.approve(item, inspectItem(item, { projectRoot: root }), HUMAN_ADMIN);
  }
}

function readLastToolResult(db: ReturnType<typeof openLog>, sid: string): string {
  const rows = db
    .query(
      "SELECT payload FROM events WHERE run_id IN (SELECT turn_run_id FROM proj_session_runs WHERE run_id = ?) AND kind = 'tool.result' ORDER BY id DESC LIMIT 1",
    )
    .all(sid) as Array<{ payload: string }>;
  return rows[0]?.payload ?? "";
}

async function waitForText(path: string, timeoutMs = 8_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (existsSync(path)) {
        const text = readFileSync(path, "utf8").trim();
        if (text.length > 0) return text;
      }
    } catch {}
    await Bun.sleep(25);
  }
  return null;
}

async function gone(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(30);
  return !isPidAlive(pid);
}

async function waitEvent(
  feed: AsyncIterator<{ method: string; params: Record<string, unknown> }>,
  sessionId: string,
  pred: (item: Record<string, unknown>) => boolean,
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await Promise.race([
      feed.next(),
      Bun.sleep(Math.max(1, deadline - Date.now())).then(() => ({ value: undefined, done: true as const })),
    ]);
    if (result.done || result.value === undefined) break;
    const value = result.value;
    if (value.method !== "event") continue;
    const p = value.params as { sessionId?: string; item?: Record<string, unknown> };
    if (p.sessionId === sessionId && p.item && pred(p.item)) return p.item;
  }
  throw new Error("timed out waiting for event");
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  for (const pid of pidsToKill.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  if (prevSkillsHome === undefined) delete process.env["KOICHI_SKILLS_HOME"];
  else process.env["KOICHI_SKILLS_HOME"] = prevSkillsHome;
});

describe("daemon cancellation of a hanging MCP start", () => {
  test("turn.interrupt during a hanging start ends the turn promptly and kills the server tree", async () => {
    const { dir, root, stateDir, userConfig } = tempEnv("mcp-daemon-start-cancel-");
    const pidFile = join(dir, "srv.pid");
    const childFile = join(dir, "child.pid");
    configureAndApprove(
      stateDir,
      root,
      userConfig,
      "hangstart",
      { MCP_FIXTURE_PID_FILE: pidFile, MCP_FIXTURE_CHILD_PID_FILE: childFile },
      ["--spawn-child", "--hang-after-start"],
    );
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      stateDir,
      db,
      catalog: defaultCatalog(),
      requireAuth: true,
      pollMs: 10,
      providerFactory: () =>
        createStubProvider([
          stubTurn({ calls: [{ id: "s1", name: "mcp_search", args: { server: "hangstart" } }] }),
          stubTurn({ text: "ok" }),
        ]),
    });
    const human = await connectLocal({ stateDir }, INFO);
    clients.push(human);
    try {
      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: root,
        mode: "auto",
        attended: false,
      });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();
      await human.request("prompt", { sessionId: sid, text: "search" });
      const pidText = await waitForText(pidFile);
      const childText = await waitForText(childFile);
      expect(pidText).not.toBeNull();
      const serverPid = Number(pidText);
      const childPid = childText ? Number(childText.trim().split(/\s+/)[0]) : 0;
      pidsToKill.push(serverPid, childPid);
      expect(isPidAlive(serverPid)).toBe(true);
      await Bun.sleep(150);
      const t0 = Date.now();
      await human.request("turn.interrupt", { sessionId: sid });
      await waitEvent(feed, sid, (item) => item["type"] === "turn.ended", 15_000);
      const endedMs = Date.now() - t0;
      expect(endedMs).toBeLessThan(3_000);
      expect(await gone(serverPid, 3_000)).toBe(true);
      expect(await gone(childPid, 3_000)).toBe(true);
    } finally {
      await human.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  });

  test("sessions.archive during a hanging start returns promptly and kills the server tree", async () => {
    const { dir, root, stateDir, userConfig } = tempEnv("mcp-daemon-archive-");
    const pidFile = join(dir, "srv.pid");
    const childFile = join(dir, "child.pid");
    configureAndApprove(
      stateDir,
      root,
      userConfig,
      "hangarchive",
      { MCP_FIXTURE_PID_FILE: pidFile, MCP_FIXTURE_CHILD_PID_FILE: childFile },
      ["--spawn-child", "--hang-after-start"],
    );
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      stateDir,
      db,
      catalog: defaultCatalog(),
      requireAuth: true,
      pollMs: 10,
      providerFactory: () =>
        createStubProvider([
          stubTurn({ calls: [{ id: "s1", name: "mcp_search", args: { server: "hangarchive" } }] }),
          stubTurn({ text: "ok" }),
        ]),
    });
    const human = await connectLocal({ stateDir }, INFO);
    clients.push(human);
    try {
      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: root,
        mode: "auto",
        attended: false,
      });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();
      await human.request("prompt", { sessionId: sid, text: "search" });
      const pidText = await waitForText(pidFile);
      const childText = await waitForText(childFile);
      expect(pidText).not.toBeNull();
      const serverPid = Number(pidText);
      const childPid = childText ? Number(childText.trim().split(/\s+/)[0]) : 0;
      pidsToKill.push(serverPid, childPid);
      expect(isPidAlive(serverPid)).toBe(true);
      await Bun.sleep(150);
      const t0 = Date.now();
      const archived = await human.request<{ session: { archived?: boolean } }>("sessions.archive", { sessionId: sid });
      const archiveMs = Date.now() - t0;
      expect(archived.session.archived).toBe(true);
      expect(archiveMs).toBeLessThan(5_000);
      expect(await gone(serverPid, 3_000)).toBe(true);
      expect(await gone(childPid, 3_000)).toBe(true);
      await waitEvent(feed, sid, (item) => item["type"] === "turn.ended", 15_000).catch(() => undefined);
    } finally {
      await human.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  });

  test("sessions.delete during a hanging start returns promptly and kills the server tree", async () => {
    const { dir, root, stateDir, userConfig } = tempEnv("mcp-daemon-delete-");
    const pidFile = join(dir, "srv.pid");
    const childFile = join(dir, "child.pid");
    configureAndApprove(
      stateDir,
      root,
      userConfig,
      "hangdelete",
      { MCP_FIXTURE_PID_FILE: pidFile, MCP_FIXTURE_CHILD_PID_FILE: childFile },
      ["--spawn-child", "--hang-after-start"],
    );
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      stateDir,
      db,
      catalog: defaultCatalog(),
      requireAuth: true,
      pollMs: 10,
      providerFactory: () => createStubProvider([stubTurn({ text: "ready" })]),
    });
    const human = await connectLocal({ stateDir }, INFO);
    clients.push(human);
    try {
      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: root,
        mode: "auto",
        attended: false,
      });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();
      await human.request("prompt", { sessionId: sid, text: "hello" });
      await waitEvent(feed, sid, (item) => item["type"] === "turn.ended", 15_000);
      const deadline = Date.now() + 2_000;
      while (daemon.sessions.get(sid)?.turn && Date.now() < deadline) await Bun.sleep(20);
      const mcp = daemon.sessions.get(sid)?.mcp;
      expect(mcp).toBeDefined();
      let searchOutcome = "";
      const searchPromise = mcp!
        .search({ server: "hangdelete" }, { sessionId: sid, projectRoot: root, mayStart: true, acceptClean: false })
        .then(
          (text) => {
            searchOutcome = text;
          },
          (e: unknown) => {
            searchOutcome = `ERR ${(e as Error).message}`;
          },
        );
      const pidText = await waitForText(pidFile);
      const childText = await waitForText(childFile);
      expect(pidText).not.toBeNull();
      const serverPid = Number(pidText);
      const childPid = childText ? Number(childText.trim().split(/\s+/)[0]) : 0;
      pidsToKill.push(serverPid, childPid);
      await Bun.sleep(150);
      const t0 = Date.now();
      const deleted = await human.request<{ sessionId: string }>("sessions.delete", { sessionId: sid });
      const deleteMs = Date.now() - t0;
      expect(deleted.sessionId).toBe(sid);
      expect(deleteMs).toBeLessThan(5_000);
      expect(await gone(serverPid, 3_000)).toBe(true);
      expect(await gone(childPid, 3_000)).toBe(true);
      await searchPromise;
      expect(searchOutcome).toContain("starting the server was cancelled");
    } finally {
      await human.close().catch(() => undefined);
      await daemon.close();
      db.close();
    }
  });

  test("daemon close during a hanging start returns promptly and kills the server tree", async () => {
    const { dir, root, stateDir, userConfig } = tempEnv("mcp-daemon-close-");
    const pidFile = join(dir, "srv.pid");
    const childFile = join(dir, "child.pid");
    configureAndApprove(
      stateDir,
      root,
      userConfig,
      "hangclose",
      { MCP_FIXTURE_PID_FILE: pidFile, MCP_FIXTURE_CHILD_PID_FILE: childFile },
      ["--spawn-child", "--hang-after-start"],
    );
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      stateDir,
      db,
      catalog: defaultCatalog(),
      requireAuth: true,
      pollMs: 10,
      providerFactory: () => createStubProvider([stubTurn({ text: "ready" })]),
    });
    const human = await connectLocal({ stateDir }, INFO);
    clients.push(human);
    try {
      const { session } = await human.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: root,
        mode: "auto",
        attended: false,
      });
      const sid = session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sid });
      const feed = human.notifications()[Symbol.asyncIterator]();
      await human.request("prompt", { sessionId: sid, text: "hello" });
      await waitEvent(feed, sid, (item) => item["type"] === "turn.ended", 15_000);
      const deadline = Date.now() + 2_000;
      while (daemon.sessions.get(sid)?.turn && Date.now() < deadline) await Bun.sleep(20);
      const mcp = daemon.sessions.get(sid)?.mcp;
      expect(mcp).toBeDefined();
      const searchPromise = mcp!
        .search({ server: "hangclose" }, { sessionId: sid, projectRoot: root, mayStart: true, acceptClean: false })
        .catch(() => undefined);
      const pidText = await waitForText(pidFile);
      const childText = await waitForText(childFile);
      expect(pidText).not.toBeNull();
      const serverPid = Number(pidText);
      const childPid = childText ? Number(childText.trim().split(/\s+/)[0]) : 0;
      pidsToKill.push(serverPid, childPid);
      await Bun.sleep(150);
      const t0 = Date.now();
      let closed = false;
      await Promise.race([
        daemon.close().then(() => {
          closed = true;
        }),
        Bun.sleep(10_000),
      ]);
      const closeMs = Date.now() - t0;
      expect(closed).toBe(true);
      expect(closeMs).toBeLessThan(5_000);
      expect(await gone(serverPid, 3_000)).toBe(true);
      expect(await gone(childPid, 3_000)).toBe(true);
      await searchPromise;
    } finally {
      await human.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      db.close();
    }
  });

  test("archiving one session's hanging start leaves another session's start working", async () => {
    const { dir, root, stateDir, userConfig } = tempEnv("mcp-daemon-two-sessions-");
    const hangPidFile = join(dir, "hang.pid");
    const hangChildFile = join(dir, "hang-child.pid");
    const quickPidFile = join(dir, "quick.pid");
    configureManyAndApprove(stateDir, root, userConfig, {
      hangfirst: {
        args: ["--spawn-child", "--hang-after-start"],
        env: { MCP_FIXTURE_PID_FILE: hangPidFile, MCP_FIXTURE_CHILD_PID_FILE: hangChildFile },
      },
      quick: {
        args: ["--discover-delay-ms", "1200", "--pid-file", quickPidFile],
      },
    });
    let turnIndex = 0;
    const db = openLog(join(stateDir, "harness.db"));
    const daemon = await startDaemon({
      stateDir,
      db,
      catalog: defaultCatalog(),
      requireAuth: true,
      pollMs: 10,
      providerFactory: () => {
        const index = turnIndex++;
        return createStubProvider(
          index === 0
            ? [
                stubTurn({ calls: [{ id: "s1", name: "mcp_search", args: { server: "hangfirst" } }] }),
                stubTurn({ text: "ok" }),
              ]
            : [
                stubTurn({ calls: [{ id: "q1", name: "mcp_search", args: { server: "quick" } }] }),
                stubTurn({ text: "ok" }),
              ],
        );
      },
    });
    const human = await connectLocal({ stateDir }, INFO);
    clients.push(human);
    try {
      const rootB = join(dir, "proj-b");
      mkdirSync(rootB, { recursive: true });
      const createdA = await human.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: root,
        mode: "auto",
        attended: false,
      });
      const createdB = await human.request<{ session: { sessionId: string } }>("sessions.create", {
        projectRoot: rootB,
        mode: "auto",
        attended: false,
      });
      const sidA = createdA.session.sessionId;
      const sidB = createdB.session.sessionId;
      await human.request("sessions.subscribe", { sessionId: sidA });
      await human.request("sessions.subscribe", { sessionId: sidB });
      const feed = human.notifications()[Symbol.asyncIterator]();
      await human.request("prompt", { sessionId: sidA, text: "search" });
      const hangPidText = await waitForText(hangPidFile);
      const hangChildText = await waitForText(hangChildFile);
      expect(hangPidText).not.toBeNull();
      const hangPid = Number(hangPidText);
      const hangChildPid = hangChildText ? Number(hangChildText.trim().split(/\s+/)[0]) : 0;
      pidsToKill.push(hangPid, hangChildPid);
      await human.request("prompt", { sessionId: sidB, text: "quick" });
      const quickPidText = await waitForText(quickPidFile);
      expect(quickPidText).not.toBeNull();
      const quickPid = Number(quickPidText);
      pidsToKill.push(quickPid);
      const t0 = Date.now();
      await human.request("sessions.archive", { sessionId: sidA });
      const archiveMs = Date.now() - t0;
      expect(archiveMs).toBeLessThan(5_000);
      expect(await gone(hangPid, 3_000)).toBe(true);
      expect(await gone(hangChildPid, 3_000)).toBe(true);
      await waitEvent(feed, sidB, (item) => item["type"] === "turn.ended", 20_000);
      const result = readLastToolResult(db, sidB);
      expect(result).toContain("quick__echo");
      expect(result).not.toContain("starting the server was cancelled");
      expect(isPidAlive(quickPid)).toBe(true);
      await daemon.close();
      expect(await gone(quickPid, 3_000)).toBe(true);
    } finally {
      await human.close().catch(() => undefined);
      await daemon.close().catch(() => undefined);
      db.close();
    }
  });
});
