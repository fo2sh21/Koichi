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
});
