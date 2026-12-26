import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { createMcpConnections } from "../src/mcp/connections.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem, type OutsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const HUMAN: Approver = { clientId: "human-1", name: "owner", kind: "human", scopes: ["admin"] };
let base: string;
const launchers: OutsideLauncher[] = [];

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-start-approval-")));
});
afterEach(async () => {
  for (const launcher of launchers.splice(0)) await launcher.close().catch(() => {});
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

async function waitForFile(path: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (existsSync(path)) {
        const text = readFileSync(path, "utf8").trim();
        if (text.length > 0) return text;
      }
    } catch {}
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function gone(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(30);
  return !isPidAlive(pid);
}

function setup(name: string) {
  const dir = mkdtempSync(join(base, "t-"));
  const root = join(dir, "proj");
  const stateDir = join(dir, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const scriptPath = join(dir, "server.mjs");
  copyFileSync(FIXTURE, scriptPath);
  const pidFile = join(dir, "srv.pid");
  const item: OutsideItem = outsideItem(
    "mcp-server",
    name,
    { command: "node", args: [scriptPath, "--pid-file", pidFile, "--discover-delay-ms", "600"] },
    { layer: "user", definedIn: join(stateDir, "config.json") },
  );
  const approvals = new OutsideApprovals(stateDir);
  approvals.approve(item, inspectItem(item, { projectRoot: root }), HUMAN);
  const launcher = new OutsideLauncher({ stateDir, approvals });
  launchers.push(launcher);
  const store = openDefinitionStore(stateDir);
  const conn = createMcpConnections({ projectRoot: root, approvals, launcher, store });
  return { dir, root, stateDir, scriptPath, pidFile, item, approvals, launcher, conn };
}

describe("approval is checked again before a started server is registered", () => {
  test("approval removed in another process while starting stops the server and refuses the client", async () => {
    const { root, stateDir, pidFile, item, conn } = setup("slow");
    const otherApprovals = new OutsideApprovals(stateDir);
    const startPromise = conn.ensureClient({ item }, { sessionId: "s1", projectRoot: root, mayStart: true, acceptClean: false });
    const pid = Number(await waitForFile(pidFile).catch(() => ""));
    let resolved: unknown = null;
    let caught: unknown = null;
    const resultPromise = startPromise.then(
      (value) => {
        resolved = value;
        return value;
      },
      (err: unknown) => {
        caught = err;
        return null;
      },
    );
    if (pid > 0) {
      // Make sure the revoke happens while the handshake is still in flight.
      otherApprovals.remove("mcp-server", "slow");
    }
    await resultPromise;
    await conn.close();
    if (pid > 0) expect(await gone(pid)).toBe(true);
    expect(resolved).toBeNull();
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("needs approval");
  }, 15_000);

  test("a program file changed on disk without a new approval while starting is refused at once", async () => {
    const { root, scriptPath, pidFile, item, conn } = setup("unapproved-change");
    const startPromise = conn.ensureClient({ item }, { sessionId: "s1", projectRoot: root, mayStart: true, acceptClean: false });
    const pid = Number(await waitForFile(pidFile));
    await new Promise((resolve) => setTimeout(resolve, 80));
    appendFileSync(scriptPath, "\n// changed on disk while starting without approval\n");
    const result = await startPromise.then(
      () => ({ resolved: true, err: null as unknown }),
      (err: unknown) => ({ resolved: false, err }),
    );
    await conn.close();
    expect(await gone(pid)).toBe(true);
    expect(result.resolved).toBe(false);
    expect((result.err as Error).message).toContain("needs approval");
  }, 15_000);

  test("a server that creates a file named in its arguments while starting stays approved", async () => {
    const { root, pidFile, item, conn } = setup("pidfile-normal");
    const res = await conn.ensureClient({ item }, { sessionId: "s1", projectRoot: root, mayStart: true, acceptClean: false });
    expect(res.client.closed).toBe(false);
    expect(Number(await waitForFile(pidFile))).toBeGreaterThan(0);
    await conn.close();
  }, 15_000);

  test("a program file changed and re-approved while starting stops the old server and refuses the client", async () => {
    const { root, stateDir, scriptPath, pidFile, item, conn } = setup("changed");
    const otherApprovals = new OutsideApprovals(stateDir);
    const startPromise = conn.ensureClient({ item }, { sessionId: "s1", projectRoot: root, mayStart: true, acceptClean: false });
    const pid = Number(await waitForFile(pidFile));
    await new Promise((resolve) => setTimeout(resolve, 80));
    appendFileSync(scriptPath, "\n// changed on disk while starting\n");
    otherApprovals.approve(item, inspectItem(item, { projectRoot: root }), HUMAN);
    const result = await startPromise.then(
      () => ({ resolved: true, err: null as unknown }),
      (err: unknown) => ({ resolved: false, err }),
    );
    await conn.close();
    expect(await gone(pid)).toBe(true);
    expect(result.resolved).toBe(false);
    expect((result.err as Error).message).toContain("needs approval");
  }, 15_000);
});
