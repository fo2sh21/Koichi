import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONRPCMessage } from "@modelcontextprotocol/client";
import { isPidAlive } from "../src/core/state-dir.ts";
import { LauncherTransport } from "../src/mcp/transport.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { NotApprovedError, OutsideLauncher } from "../src/outside/launch.ts";

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const person: Approver = { clientId: "c1", name: "laptop", kind: "human", scopes: ["admin"] };

let base: string;
let project: string;
let stateDir: string;
let approvals: OutsideApprovals;
let launcher: OutsideLauncher;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-transport-")));
});
beforeEach(() => {
  const dir = mkdtempSync(join(base, "t-"));
  project = join(dir, "project");
  stateDir = join(dir, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  copyFileSync(FIXTURE, join(project, "server.mjs"));
  approvals = new OutsideApprovals(stateDir);
  launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
});
afterEach(async () => {
  await launcher.close();
});
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function serverItem(args: string[] = [], name = "fixture") {
  return outsideItem(
    "mcp-server",
    name,
    { command: "node", args: ["./server.mjs", ...args] },
    { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
  );
}

function approve(item: ReturnType<typeof serverItem>): void {
  approvals.approve(item, inspectItem(item, { projectRoot: project }), person);
}

function failure(promise: Promise<unknown>): Promise<Error | undefined> {
  return promise.then(
    () => undefined,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

async function gone(pid: number, maxWaitMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await Bun.sleep(40);
  }
  return !isPidAlive(pid);
}

async function waitForFile(path: string, maxWaitMs = 5_000): Promise<string> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const content = readFileSync(path, "utf8").trim();
      if (content) return content;
    } catch {}
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

function parsePids(content: string): number[] {
  return content
    .split(/\s+/)
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n > 0);
}

function makeTransport(item: ReturnType<typeof serverItem>, opts: { startLimitMs?: number; maxLineBytes?: number; maxConsecutiveNonJson?: number } = {}) {
  return new LauncherTransport({
    launcher,
    item,
    sessionId: "s1",
    projectRoot: project,
    ...opts,
  });
}

describe("LauncherTransport", () => {
  test("does not start unapproved items", async () => {
    const t = makeTransport(serverItem());
    const err = await failure(t.start());
    expect(err).toBeInstanceOf(NotApprovedError);
  });

  test("handles CRLF line endings and UTF-8 characters split across chunks", async () => {
    const item = serverItem(["--use-crlf", "--split-utf8", "--instructions", "héllo 🌍 日本語"]);
    approve(item);
    const t = makeTransport(item);
    const messages: JSONRPCMessage[] = [];
    let gotMsg!: () => void;
    const waitMsg = new Promise<void>((r) => (gotMsg = r));
    t.onmessage = (m) => {
      messages.push(m);
      gotMsg();
    };
    await t.start();
    t.ready();
    await t.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    await waitMsg;
    expect(messages).toHaveLength(1);
    const res = (messages[0] as { result?: { instructions?: string } }).result;
    expect(res?.instructions).toBe("héllo 🌍 日本語");
    await t.close();
    expect(t.closed).toBe(true);
  });

  test("drops single non-JSON lines and resets counter after valid JSON", async () => {
    const item = serverItem(["--garbage-before-reply", "19"]);
    approve(item);
    const t = makeTransport(item);
    const messages: JSONRPCMessage[] = [];
    const waiters: Array<() => void> = [];
    t.onmessage = (m) => {
      messages.push(m);
      waiters.shift()?.();
    };
    const nextMsg = () => new Promise<void>((r) => waiters.push(r));

    await t.start();
    t.ready();
    const first = nextMsg();
    await t.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    await first;
    const second = nextMsg();
    await t.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await second;
    expect(messages).toHaveLength(2);
    expect(t.closed).toBe(false);
    await t.close();
  });

  test("closes and kills process tree after 20 non-JSON lines in a row", async () => {
    const childPidFile = join(project, "child.pid");
    const item = serverItem(["--spawn-child", "--child-pid-file", childPidFile, "--garbage-before-reply", "20"]);
    approve(item);
    const t = makeTransport(item);
    const errors: Error[] = [];
    let closed!: () => void;
    const waitClose = new Promise<void>((r) => (closed = r));
    t.onerror = (e) => errors.push(e);
    t.onclose = () => closed();

    await t.start();
    t.ready();
    const parentPid = t.pid!;
    const childPid = parsePids(await waitForFile(childPidFile))[0]!;
    await t.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    await waitClose;

    expect(t.closed).toBe(true);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]!.message).toContain("20 unreadable lines");
    expect(await gone(parentPid)).toBe(true);
    expect(await gone(childPid)).toBe(true);
  });

  test("closes and kills process tree on a line larger than maxLineBytes", async () => {
    const childPidFile = join(project, "child-line.pid");
    const item = serverItem([
      "--spawn-child",
      "--child-pid-file",
      childPidFile,
      "--call-behavior",
      "flood-line",
      "--flood-line-bytes",
      "4096",
    ]);
    approve(item);
    const t = makeTransport(item, { maxLineBytes: 1024 });
    const errors: Error[] = [];
    let closed!: () => void;
    const waitClose = new Promise<void>((r) => (closed = r));
    t.onerror = (e) => errors.push(e);
    t.onclose = () => closed();

    await t.start();
    t.ready();
    const parentPid = t.pid!;
    const childPid = parsePids(await waitForFile(childPidFile))[0]!;
    await t.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } });
    await waitClose;

    expect(t.closed).toBe(true);
    expect(errors[0]?.message).toContain("1024 bytes");
    expect(await gone(parentPid)).toBe(true);
    expect(await gone(childPid)).toBe(true);
  });

  test("closes and kills process tree on a real >10 MB line", async () => {
    const childPidFile = join(project, "child-10mb.pid");
    const item = serverItem([
      "--spawn-child",
      "--child-pid-file",
      childPidFile,
      "--call-behavior",
      "flood-line",
      "--flood-line-bytes",
      String(11 * 1024 * 1024),
    ]);
    approve(item);
    const t = makeTransport(item);
    const errors: Error[] = [];
    let closed!: () => void;
    const waitClose = new Promise<void>((r) => (closed = r));
    t.onerror = (e) => errors.push(e);
    t.onclose = () => closed();

    await t.start();
    t.ready();
    const parentPid = t.pid!;
    const childPid = parsePids(await waitForFile(childPidFile))[0]!;
    await t.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } });
    await waitClose;

    expect(t.closed).toBe(true);
    expect(t.closeReason).toMatch(/10485760 bytes|more than 8 MB/);
    expect(await gone(parentPid)).toBe(true);
    expect(await gone(childPid)).toBe(true);
  });

  test("close() stops the whole process tree before invoking onclose", async () => {
    const childPidFile = join(project, "child-close.pid");
    const item = serverItem(["--spawn-child", "--child-pid-file", childPidFile]);
    approve(item);
    const t = makeTransport(item);
    await t.start();
    t.ready();
    const parentPid = t.pid!;
    const childPid = parsePids(await waitForFile(childPidFile))[0]!;
    expect(isPidAlive(parentPid)).toBe(true);
    expect(isPidAlive(childPid)).toBe(true);

    let parentAliveAtClose = true;
    let childAliveAtClose = true;
    t.onclose = () => {
      parentAliveAtClose = isPidAlive(parentPid);
      childAliveAtClose = isPidAlive(childPid);
    };
    await t.close();
    expect(parentAliveAtClose).toBe(false);
    expect(childAliveAtClose).toBe(false);
    expect(await gone(parentPid)).toBe(true);
    expect(await gone(childPid)).toBe(true);
  });

  test("process exit closes the transport and subsequent sends fail", async () => {
    const item = serverItem(["--call-behavior", "die"]);
    approve(item);
    const t = makeTransport(item);
    let closed!: () => void;
    const waitClose = new Promise<void>((r) => (closed = r));
    t.onclose = () => closed();

    await t.start();
    t.ready();
    await t.send({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } });
    await waitClose;

    expect(t.closed).toBe(true);
    expect(await failure(t.send({ jsonrpc: "2.0", id: 2, method: "ping" }))).toBeDefined();
  });

  test("stops the tree when startLimitMs expires before ready()", async () => {
    const childPidFile = join(project, "child-start.pid");
    const item = serverItem(["--spawn-child", "--child-pid-file", childPidFile, "--hang-after-start"]);
    approve(item);
    const t = makeTransport(item, { startLimitMs: 400 });
    let closed!: () => void;
    const waitClose = new Promise<void>((r) => (closed = r));
    t.onclose = () => closed();

    await t.start();
    const parentPid = t.pid!;
    const childPid = parsePids(await waitForFile(childPidFile))[0]!;
    await waitClose;

    expect(t.closed).toBe(true);
    expect(await gone(parentPid)).toBe(true);
    expect(await gone(childPid)).toBe(true);
  });
});
