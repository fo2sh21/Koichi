import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import {
  createSessionMcp,
  loadMcpConfigForProject,
  mcpOutsideItemsForState,
  openMcpSetForProject,
  runWithMcpCleanup,
} from "../src/runtime/mcp-home.ts";

setDefaultTimeout(30_000);

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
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

async function waitDead(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isAlive(pid);
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("mcp-home", () => {
  test("returns undefined and creates no files when nothing is configured", () => {
    const root = tempDir("koichi-mcp-home-empty-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    expect(mcpOutsideItemsForState(stateDir, projectRoot)).toEqual([]);
    expect(openMcpSetForProject({ stateDir, projectRoot })).toBeUndefined();
    expect(existsSync(join(stateDir, "mcp"))).toBe(false);
    expect(existsSync(join(stateDir, "outside-approvals.json"))).toBe(false);
  });

  test("sync keeps unchanged server running, stops changed or removed servers, and adds new ones", async () => {
    const root = tempDir("koichi-mcp-home-sync-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const pidA = join(root, "a.pid");
    const pidB1 = join(root, "b1.pid");
    const pidB2 = join(root, "b2.pid");
    const toolsA = join(root, "a-tools.json");
    const toolsB = join(root, "b-tools.json");
    const toolsC = join(root, "c-tools.json");
    writeJson(toolsA, [{ name: "ping", description: "ping a", inputSchema: { type: "object", properties: {} } }]);
    writeJson(toolsB, [{ name: "echo", description: "echo b", inputSchema: { type: "object", properties: {} } }]);
    writeJson(toolsC, [{ name: "wave", description: "wave c", inputSchema: { type: "object", properties: {} } }]);

    writeJson(userPath, {
      mcp: {
        servers: {
          alpha: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsA, "--pid-file", pidA], purpose: "first" },
          beta: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsB, "--pid-file", pidB1] },
        },
        showInFull: ["alpha__ping"],
      },
    });

    const approvals = new OutsideApprovals(stateDir);
    const initial = loadMcpConfigForProject(stateDir, projectRoot);
    for (const s of initial.servers) {
      approvals.approve(s.item, inspectItem(s.item, { projectRoot }), HUMAN_ADMIN);
    }
    const mcp = createSessionMcp({ stateDir, projectRoot, config: initial, approvals });
    try {
      await mcp.search({ server: "alpha" }, { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false });
      await mcp.search({ server: "beta" }, { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false });
      const alphaPid1 = Number(readFileSync(pidA, "utf8").trim());
      const betaPid1 = Number(readFileSync(pidB1, "utf8").trim());
      expect(isAlive(alphaPid1)).toBe(true);
      expect(isAlive(betaPid1)).toBe(true);
      expect(mcp.shownInFull().map((d) => d.name)).toEqual(["alpha__ping", "beta__echo"]);

      writeJson(userPath, {
        mcp: {
          servers: {
            alpha: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsA, "--pid-file", pidA], purpose: "updated" },
            gamma: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsC, "--pid-file", join(root, "c.pid")] },
          },
          showInFull: [],
        },
      });
      const updated = loadMcpConfigForProject(stateDir, projectRoot);
      for (const s of updated.servers) {
        if (s.item.name === "gamma") approvals.approve(s.item, inspectItem(s.item, { projectRoot }), HUMAN_ADMIN);
      }
      expect(mcp.sync(updated)).toBe(true);
      await mcp.waitPendingCloses();

      expect(isAlive(alphaPid1)).toBe(true);
      expect(await waitDead(betaPid1)).toBe(true);
      expect(mcp.promptServers()).toEqual([{ name: "alpha", purpose: "updated" }, { name: "gamma" }]);
      expect(mcp.shownInFull()).toEqual([]);

      writeJson(userPath, {
        mcp: {
          servers: {
            alpha: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsA, "--pid-file", pidA] },
            beta: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsB, "--pid-file", pidB2] },
          },
        },
      });
      const updated2 = loadMcpConfigForProject(stateDir, projectRoot);
      for (const s of updated2.servers) {
        if (s.item.name === "beta") approvals.approve(s.item, inspectItem(s.item, { projectRoot }), HUMAN_ADMIN);
      }
      mcp.sync(updated2);
      await mcp.waitPendingCloses();
      expect(isAlive(alphaPid1)).toBe(true);
      expect(mcp.items().map((i) => i.name)).toEqual(["alpha", "beta"]);
    } finally {
      await mcp.close();
    }
    const alphaPidFinal = Number(readFileSync(pidA, "utf8").trim());
    expect(await waitDead(alphaPidFinal)).toBe(true);
    expect(mcp.sync(initial)).toBe(false);
    expect(mcp.serverCount).toBe(0);
  });

  test("runWithMcpCleanup closes server and its child process even when the run throws", async () => {
    const root = tempDir("koichi-mcp-home-cleanup-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const pidFile = join(root, "server.pid");
    const childPidFile = join(root, "children.pid");
    const toolsFile = join(root, "tools.json");
    writeJson(toolsFile, [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsFile, "--pid-file", pidFile, "--child-pid-file", childPidFile, "--spawn-child"] },
        },
      },
    });
    const approvals = new OutsideApprovals(stateDir);
    const items = mcpOutsideItemsForState(stateDir, projectRoot);
    approvals.approve(items[0]!, inspectItem(items[0]!, { projectRoot }), HUMAN_ADMIN);

    const mcp = openMcpSetForProject({ stateDir, projectRoot, approvals });
    expect(mcp).toBeDefined();
    let caught: unknown;
    try {
      await runWithMcpCleanup(mcp, async () => {
        await mcp!.search({ server: "demo" }, { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false });
        throw new Error("boom");
      });
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof Error && caught.message).toBe("boom");
    const serverPid = Number(readFileSync(pidFile, "utf8").trim());
    const childPids = readFileSync(childPidFile, "utf8").trim().split(/\s+/).filter(Boolean).map(Number);
    expect(serverPid).toBeGreaterThan(0);
    expect(childPids.length).toBeGreaterThan(0);
    expect(await waitDead(serverPid)).toBe(true);
    for (const cpid of childPids) {
      expect(await waitDead(cpid)).toBe(true);
    }
  });
});
