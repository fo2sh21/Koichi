import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { createMcpConnections, type McpConnections } from "../src/mcp/connections.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import type { McpCallContext } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem, type OutsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

setDefaultTimeout(60_000);

const FIXTURE = resolve(import.meta.dir, "fixtures", "mcp", "server.mjs");
const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const baseDirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
const pidsToKill: number[] = [];
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-connections-cancel-")));
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  for (const pid of pidsToKill.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  for (const dir of baseDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

class HookLauncher extends OutsideLauncher {
  afterApprovedCheck: (() => void) | null = null;

  override stillApproved(item: OutsideItem, projectRoot: string, startedHash: string, startedCodeHash: string): boolean {
    const ok = super.stillApproved(item, projectRoot, startedHash, startedCodeHash);
    const hook = this.afterApprovedCheck;
    this.afterApprovedCheck = null;
    hook?.();
    return ok;
  }
}

function setup() {
  const dir = mkdtempSync(join(base, "t-"));
  baseDirs.push(dir);
  const project = join(dir, "project");
  const stateDir = join(dir, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  copyFileSync(FIXTURE, join(project, "server.mjs"));
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new HookLauncher({ stateDir, approvals, recheckMs: 50 });
  closers.push(() => launcher.close());
  const store = openDefinitionStore(stateDir);
  const conn = createMcpConnections({ projectRoot: project, approvals, launcher, store });
  closers.push(() => conn.close());
  const makeItem = (name: string, args: string[]): OutsideItem => {
    const item = outsideItem(
      "mcp-server",
      name,
      { command: "node", args: ["./server.mjs", ...args] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
    );
    approvals.approve(item, inspectItem(item, { projectRoot: project }), HUMAN);
    return item;
  };
  const ctx = (sessionId: string, signal?: AbortSignal): McpCallContext => ({
    sessionId,
    projectRoot: project,
    mayStart: true,
    acceptClean: false,
    ...(signal ? { signal } : {}),
  });
  return { dir, project, stateDir, approvals, launcher, conn, makeItem, ctx };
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

describe("cancelling starts owned by a connection set", () => {
  test("close() stops a hanging start promptly, and later starts still refuse", async () => {
    const s = setup();
    const pidFile = join(s.dir, "hang.pid");
    const childFile = join(s.dir, "hang-child.pid");
    const hang = s.makeItem("hang", ["--pid-file", pidFile, "--child-pid-file", childFile, "--spawn-child", "--hang-after-start"]);
    const startErr = failure(s.conn.ensureClient({ item: hang }, s.ctx("s1")));
    const pid = await readPid(pidFile);
    const childPid = await readPid(childFile);
    const t0 = Date.now();
    await s.conn.close();
    const closeMs = Date.now() - t0;
    const err = await startErr;
    expect(err?.message).toBe("starting the server was cancelled");
    expect(closeMs).toBeLessThan(5_000);
    expect(await gone(pid, 3_000)).toBe(true);
    expect(await gone(childPid, 3_000)).toBe(true);

    const afterPid = join(s.dir, "after.pid");
    const later = s.makeItem("later", ["--pid-file", afterPid]);
    const t1 = Date.now();
    const errLater = await failure(s.conn.ensureClient({ item: later }, s.ctx("s1")));
    expect(errLater?.message).toBe("Koichi is shutting down.");
    expect(Date.now() - t1).toBeLessThan(1_000);
    await Bun.sleep(150);
    expect(existsSync(afterPid)).toBe(false);
    expect(s.conn.liveClientFor("s1", "later")).toBeNull();
  });

  test("a start that begins while close() is already running still refuses", async () => {
    const s = setup();
    const closing = s.conn.close();
    const pidFile = join(s.dir, "late.pid");
    const item = s.makeItem("late", ["--pid-file", pidFile]);
    const err = await failure(s.conn.ensureClient({ item }, s.ctx("s1")));
    expect(err?.message).toBe("Koichi is shutting down.");
    await closing;
    await Bun.sleep(150);
    expect(existsSync(pidFile)).toBe(false);
  });

  test("a start that finishes as close() is called is stopped and not kept", async () => {
    const s = setup();
    let closing: Promise<void> | null = null;
    s.launcher.afterApprovedCheck = () => {
      closing = s.conn.close();
    };
    const pidFile = join(s.dir, "race.pid");
    const item = s.makeItem("race", ["--pid-file", pidFile]);
    const startErr = failure(s.conn.ensureClient({ item }, s.ctx("s1")));
    const pid = await readPid(pidFile);
    const err = await startErr;
    expect(err).toBeInstanceOf(Error);
    expect(err?.message).toBe("Koichi is shutting down.");
    expect(closing).not.toBeNull();
    await closing;
    expect(s.conn.liveClientFor("s1", "race")).toBeNull();
    expect(await gone(pid, 3_000)).toBe(true);
  });

  test("stopSession stops only that session's start and leaves another session's start working", async () => {
    const s = setup();
    const hangPidFile = join(s.dir, "s1.pid");
    const hangChildFile = join(s.dir, "s1-child.pid");
    const hang = s.makeItem("hang", ["--pid-file", hangPidFile, "--child-pid-file", hangChildFile, "--spawn-child", "--hang-after-start"]);
    const quickPidFile = join(s.dir, "s2.pid");
    const quick = s.makeItem("quick", ["--pid-file", quickPidFile, "--discover-delay-ms", "1500"]);
    const hangErr = failure(s.conn.ensureClient({ item: hang }, s.ctx("s1")));
    const hangPid = await readPid(hangPidFile);
    const hangChildPid = await readPid(hangChildFile);
    let quickDone = false;
    const quickPromise = s.conn.ensureClient({ item: quick }, s.ctx("s2")).then((result) => {
      quickDone = true;
      return result;
    });
    const quickErr = failure(quickPromise);
    const quickPid = await readPid(quickPidFile);
    expect(quickDone).toBe(false);
    const t0 = Date.now();
    await s.conn.stopSession("s1");
    const stopMs = Date.now() - t0;
    expect(stopMs).toBeLessThan(5_000);
    expect((await hangErr)?.message).toBe("starting the server was cancelled");
    expect(await gone(hangPid, 3_000)).toBe(true);
    expect(await gone(hangChildPid, 3_000)).toBe(true);
    const quickResult = await quickPromise;
    expect(await quickErr).toBeUndefined();
    expect(quickResult.client.closed).toBe(false);
    const out = await quickResult.client.call("echo", { text: "still good" });
    expect(out.text).toContain("still good");
    expect(isPidAlive(quickPid)).toBe(true);
  });

  test("a caller signal aborted during start stops that start, and a quiet caller signal leaves a finished start alone", async () => {
    const s = setup();
    const pidFile = join(s.dir, "caller.pid");
    const item = s.makeItem("caller", ["--pid-file", pidFile, "--spawn-child", "--hang-after-start"]);
    const ac = new AbortController();
    const startErr = failure(s.conn.ensureClient({ item }, s.ctx("s1", ac.signal)));
    const pid = await readPid(pidFile);
    await Bun.sleep(100);
    const abortAt = Date.now();
    ac.abort();
    const err = await startErr;
    expect(err?.message).toBe("starting the server was cancelled");
    expect(Date.now() - abortAt).toBeLessThan(3_000);
    expect(await gone(pid, 3_000)).toBe(true);

    const quietPidFile = join(s.dir, "quiet.pid");
    const ok = s.makeItem("quiet", ["--pid-file", quietPidFile]);
    const quiet = new AbortController();
    const started = await s.conn.ensureClient({ item: ok }, s.ctx("s2", quiet.signal));
    const quietPid = await readPid(quietPidFile);
    quiet.abort();
    await Bun.sleep(100);
    expect(started.client.closed).toBe(false);
    expect(isPidAlive(quietPid)).toBe(true);
    const out = await started.client.call("echo", { text: "fine" });
    expect(out.text).toContain("fine");
  });

  test("removing approval during a program start stops it at once and allows a later start", async () => {
    const s = setup();
    const pidFile = join(s.dir, "remove.pid");
    const item = s.makeItem("removeprog", ["--pid-file", pidFile, "--discover-delay-ms", "2500"]);
    const startErr = failure(s.conn.ensureClient({ item }, s.ctx("s1")));
    const pid = await readPid(pidFile);
    await Bun.sleep(50);
    const t0 = Date.now();
    s.approvals.remove("mcp-server", "removeprog");
    const err = await startErr;
    const elapsed = Date.now() - t0;
    expect(err?.message).toBe('Server "removeprog" needs approval: search with server set to its name.');
    expect(elapsed).toBeLessThan(1_200);
    expect(await gone(pid, 3_000)).toBe(true);
    expect(s.conn.liveClientFor("s1", "removeprog")).toBeNull();

    s.approvals.approve(item, inspectItem(item, { projectRoot: s.project }), HUMAN);
    const again = await s.conn.ensureClient({ item }, s.ctx("s1"));
    expect(again.client.closed).toBe(false);
    const out = await again.client.call("echo", { text: "back" });
    expect(out.text).toContain("back");
  });
});
