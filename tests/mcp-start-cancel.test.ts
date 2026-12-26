import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openMcpClient } from "../src/mcp/client.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import { McpServerError, type McpCallContext } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { runWithMcpCleanup } from "../src/runtime/mcp-home.ts";

setDefaultTimeout(60_000);

const FIXTURE = resolve(import.meta.dir, "fixtures", "mcp", "server.mjs");
const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const dirs: string[] = [];
const launchers: OutsideLauncher[] = [];
const pidsToKill: number[] = [];
const closers: Array<() => Promise<void>> = [];
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-start-cancel-")));
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  for (const launcher of launchers.splice(0)) await launcher.close().catch(() => {});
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
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function setup(name: string, extraArgs: string[] = []) {
  const dir = mkdtempSync(join(base, "t-"));
  dirs.push(dir);
  const project = join(dir, "project");
  const stateDir = join(dir, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  const pidFile = join(dir, "srv.pid");
  const childFile = join(dir, "child.pid");
  const item = outsideItem(
    "mcp-server",
    name,
    {
      command: process.execPath,
      args: [FIXTURE, "--pid-file", pidFile, "--child-pid-file", childFile, ...extraArgs],
    },
    { layer: "user", definedIn: join(stateDir, "config.json") },
  );
  const approvals = new OutsideApprovals(stateDir);
  approvals.approve(item, inspectItem(item, { projectRoot: project }), HUMAN);
  const launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
  launchers.push(launcher);
  return { dir, project, stateDir, pidFile, childFile, item, approvals, launcher };
}

function failure(promise: Promise<unknown>): Promise<Error | undefined> {
  return promise.then(
    () => undefined,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

async function waitForText(path: string, timeoutMs = 5_000): Promise<string> {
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

async function readPid(path: string, timeoutMs = 5_000): Promise<number> {
  const pid = Number((await waitForText(path, timeoutMs)).trim().split(/\s+/)[0]);
  if (Number.isInteger(pid) && pid > 0) pidsToKill.push(pid);
  return pid;
}

async function gone(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(30);
  return !isPidAlive(pid);
}

describe("cancelling an MCP server start", () => {
  test("aborting a hanging start stops the server tree, fails promptly, and leaves no unhandled rejection", async () => {
    const s = setup("hangstart", ["--spawn-child", "--hang-after-start"]);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const ac = new AbortController();
      const start = openMcpClient({
        launcher: s.launcher,
        item: s.item,
        sessionId: "s1",
        projectRoot: s.project,
        signal: ac.signal,
      });
      const pid = await readPid(s.pidFile);
      const childPid = await readPid(s.childFile);
      await Bun.sleep(200);
      const abortAt = Date.now();
      ac.abort(new Error("caller stopped"));
      const err = await failure(start);
      const settleMs = Date.now() - abortAt;
      expect(err).toBeInstanceOf(McpServerError);
      expect(err?.message).toBe("starting the server was cancelled");
      expect(settleMs).toBeLessThan(3_000);
      expect(await gone(pid, 3_000)).toBe(true);
      expect(await gone(childPid, 3_000)).toBe(true);
      await Bun.sleep(100);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("a signal already aborted before the start fails at once and starts nothing", async () => {
    const s = setup("preabort", ["--spawn-child", "--hang-after-start"]);
    const ac = new AbortController();
    ac.abort();
    const t0 = Date.now();
    const err = await failure(
      openMcpClient({
        launcher: s.launcher,
        item: s.item,
        sessionId: "s1",
        projectRoot: s.project,
        signal: ac.signal,
      }),
    );
    expect(err).toBeInstanceOf(McpServerError);
    expect(err?.message).toBe("starting the server was cancelled");
    expect(Date.now() - t0).toBeLessThan(1_000);
    await Bun.sleep(150);
    expect(existsSync(s.pidFile)).toBe(false);
  });

  test("aborting right after the call begins fails promptly and leaves no server running", async () => {
    const s = setup("immediate-abort", ["--spawn-child", "--hang-after-start"]);
    const ac = new AbortController();
    const start = openMcpClient({
      launcher: s.launcher,
      item: s.item,
      sessionId: "s1",
      projectRoot: s.project,
      signal: ac.signal,
    });
    const t0 = Date.now();
    ac.abort();
    const err = await failure(start);
    expect(err).toBeInstanceOf(McpServerError);
    expect(err?.message).toBe("starting the server was cancelled");
    expect(Date.now() - t0).toBeLessThan(3_000);
    const deadline = Date.now() + 500;
    let pid = 0;
    let childPid = 0;
    while (Date.now() < deadline && (pid === 0 || childPid === 0)) {
      try {
        if (pid === 0) pid = Number(readFileSync(s.pidFile, "utf8").trim()) || 0;
      } catch {}
      try {
        if (childPid === 0) childPid = Number(readFileSync(s.childFile, "utf8").trim().split(/\s+/)[0]) || 0;
      } catch {}
      await Bun.sleep(20);
    }
    if (pid > 0) {
      pidsToKill.push(pid);
      expect(await gone(pid, 3_000)).toBe(true);
    }
    if (childPid > 0) {
      pidsToKill.push(childPid);
      expect(await gone(childPid, 3_000)).toBe(true);
    }
  });

  test("a signal that never aborts leaves a normal start and later use working", async () => {
    const s = setup("normal");
    const ac = new AbortController();
    const client = await openMcpClient({
      launcher: s.launcher,
      item: s.item,
      sessionId: "s1",
      projectRoot: s.project,
      signal: ac.signal,
    });
    try {
      const listing = await client.list();
      expect(listing.tools.map((t) => t.name)).toContain("echo");
      const out = await client.call("echo", { text: "hello there" });
      const pid = Number(/"pid":(\d+)/.exec(out.text)?.[1] ?? 0);
      expect(pid).toBeGreaterThan(0);
      pidsToKill.push(pid);
      ac.abort();
      await Bun.sleep(100);
      expect(isPidAlive(pid)).toBe(true);
      const again = await client.call("echo", { text: "still here" });
      expect(again.text).toContain("still here");
    } finally {
      await client.close();
    }
  });

  test("Ctrl+C during a hanging start stops the server tree and returns promptly", async () => {
    const s = setup("hangcleanup", ["--spawn-child", "--hang-after-start"]);
    const mcp = createMcpSet({
      config: { servers: [{ item: s.item }], showInFull: [], errors: [] },
      stateDir: s.stateDir,
      projectRoot: s.project,
      approvals: s.approvals,
      launcher: s.launcher,
      store: openDefinitionStore(s.stateDir),
      allowed: openAllowedTools(s.stateDir),
    });
    closers.push(() => mcp.close());
    const ctx: McpCallContext = { sessionId: "s1", projectRoot: s.project, mayStart: true, acceptClean: false };
    let outcome = "";
    let sigintAt = 0;
    let pid = 0;
    let childPid = 0;
    await runWithMcpCleanup(mcp, async (signal) => {
      const pending = mcp.search({ server: "hangcleanup" }, { ...ctx, ...(signal ? { signal } : {}) }).then(
        (text) => {
          outcome = text;
        },
        (e: unknown) => {
          outcome = `ERR ${(e as Error).message}`;
        },
      );
      pid = await readPid(s.pidFile);
      childPid = await readPid(s.childFile);
      await Bun.sleep(150);
      sigintAt = Date.now();
      process.emit("SIGINT", "SIGINT");
      await pending;
    });
    const elapsedMs = Date.now() - sigintAt;
    expect(outcome).toContain("starting the server was cancelled");
    expect(elapsedMs).toBeLessThan(3_000);
    expect(await gone(pid, 3_000)).toBe(true);
    expect(await gone(childPid, 3_000)).toBe(true);
  });
});
