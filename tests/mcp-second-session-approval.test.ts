import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { createMcpConnections } from "../src/mcp/connections.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import type { McpCallContext } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

setDefaultTimeout(30_000);

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const closers: Array<() => Promise<void>> = [];
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-second-session-")));
});
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function scratch(prefix: string) {
  const dir = mkdtempSync(join(base, prefix));
  const stateDir = join(dir, "state");
  const projectRoot = join(dir, "project");
  mkdirSync(stateDir);
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  copyFileSync(FIXTURE, join(projectRoot, "server.mjs"));
  const dataFile = join(projectRoot, "data.db");
  writeFileSync(dataFile, "old data\n");
  const item = outsideItem(
    "mcp-server",
    "db",
    { command: "node", args: ["./server.mjs", "./data.db"] },
    { layer: "project", definedIn: ".koichi/config.json", projectRoot },
  );
  const approvals = new OutsideApprovals(stateDir);
  const seen = inspectItem(item, { projectRoot });
  approvals.approve(item, seen, HUMAN);
  const launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
  closers.push(() => launcher.close());
  return { dir, stateDir, projectRoot, dataFile, script: join(projectRoot, "server.mjs"), item, approvals, launcher, seen };
}

function ctx(projectRoot: string, sessionId: string): McpCallContext {
  return { sessionId, projectRoot, mayStart: true, acceptClean: false };
}

function parsePid(text: string): number {
  const match = /"pid"\s*:\s*(\d+)/.exec(text.replace(/\\"/g, '"'));
  expect(match).not.toBeNull();
  return Number(match![1]);
}

async function gone(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) await Bun.sleep(30);
  return !isPidAlive(pid);
}

function failure(promise: Promise<unknown>): Promise<Error> {
  return promise.then(
    () => new Error("no failure"),
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );
}

describe("a second session does not stop the first session's healthy server", () => {
  test("a new start is refused after a data change, keeps the first client, and starts after approval", async () => {
    const s = scratch("conn-");
    const store = openDefinitionStore(s.stateDir);
    const conn = createMcpConnections({ projectRoot: s.projectRoot, approvals: s.approvals, launcher: s.launcher, store });
    closers.push(() => conn.close());
    const entry = { item: s.item };
    const first = await conn.ensureClient(entry, ctx(s.projectRoot, "s1"));
    const pid1 = parsePid((await first.client.call("echo", { text: "one" })).text);
    writeFileSync(s.dataFile, "new data\n");
    const afterData = inspectItem(s.item, { projectRoot: s.projectRoot });
    expect(afterData.hash).not.toBe(s.seen.hash);
    expect(afterData.codeHash).toBe(s.seen.codeHash);

    expect(conn.refreshApproval(entry, s.projectRoot, "s1")).toBe(s.seen.hash);
    const refused = await failure(conn.ensureClient(entry, ctx(s.projectRoot, "s2")));
    expect(refused.message).toContain("needs approval");
    const live1 = conn.liveClientFor("s1", "db");
    expect(live1).not.toBeNull();
    expect(parsePid((await live1!.client.call("echo", { text: "still" })).text)).toBe(pid1);
    expect(isPidAlive(pid1)).toBe(true);

    s.approvals.approve(s.item, afterData, HUMAN);
    const second = await conn.ensureClient(entry, ctx(s.projectRoot, "s2"));
    const pid2 = parsePid((await second.client.call("echo", { text: "two" })).text);
    expect(pid2).not.toBe(pid1);
    expect(isPidAlive(pid1)).toBe(true);
    expect(isPidAlive(pid2)).toBe(true);
    const again1 = await conn.ensureClient(entry, ctx(s.projectRoot, "s1"));
    expect(parsePid((await again1.client.call("echo", { text: "again one" })).text)).toBe(pid1);

    appendFileSync(s.script, "\n// changed on disk\n");
    expect(conn.refreshApproval(entry, s.projectRoot)).toBeNull();
    expect(await gone(pid1, 2_500)).toBe(true);
    expect(await gone(pid2, 2_500)).toBe(true);
  });

  test("itemNeedingApproval asks for the session without a live client, then both sessions run and code changes stop all", async () => {
    const s = scratch("service-");
    const config = { servers: [{ item: s.item }], showInFull: [], errors: [] };
    const store = openDefinitionStore(s.stateDir);
    const mcp = createMcpSet({
      config,
      stateDir: s.stateDir,
      projectRoot: s.projectRoot,
      approvals: s.approvals,
      launcher: s.launcher,
      store,
      allowed: openAllowedTools(s.stateDir),
    });
    closers.push(() => mcp.close());
    const s1 = ctx(s.projectRoot, "s1");
    const s2 = ctx(s.projectRoot, "s2");
    const listed1 = await mcp.search({ server: "db" }, s1);
    expect(listed1).toContain("db__echo");
    const def1 = mcp.lookup("db__echo")!;
    const pid1 = parsePid(String(await def1.run({ text: "one" }, { projectRoot: s.projectRoot, mcp, mcpCall: s1 })));
    expect(mcp.itemNeedingApproval("db__echo", {})).toBeUndefined();
    expect(mcp.itemNeedingApproval("db__echo", {}, "s1")).toBeUndefined();

    writeFileSync(s.dataFile, "new data\n");
    expect(mcp.itemNeedingApproval("db__echo", {}, "s1")).toBeUndefined();
    expect(mcp.itemNeedingApproval("db__echo", {}, "s2")).toBe(s.item);
    expect(mcp.itemNeedingApproval("db__echo", {})).toBe(s.item);
    expect(isPidAlive(pid1)).toBe(true);

    const afterData = inspectItem(s.item, { projectRoot: s.projectRoot });
    s.approvals.approve(s.item, afterData, HUMAN);
    const listed2 = await mcp.search({ server: "db" }, s2);
    expect(listed2).toContain("db__echo");
    const def = mcp.lookup("db__echo")!;
    const out1 = String(await def.run({ text: "first again" }, { projectRoot: s.projectRoot, mcp, mcpCall: s1 }));
    const out2 = String(await def.run({ text: "second" }, { projectRoot: s.projectRoot, mcp, mcpCall: s2 }));
    const pid1Again = parsePid(out1);
    const pid2 = parsePid(out2);
    expect(pid1Again).toBe(pid1);
    expect(pid2).not.toBe(pid1);
    expect(isPidAlive(pid1)).toBe(true);
    expect(isPidAlive(pid2)).toBe(true);

    appendFileSync(s.script, "\n// changed on disk\n");
    mcp.rereadApproval();
    expect(await gone(pid1, 2_500)).toBe(true);
    expect(await gone(pid2, 2_500)).toBe(true);
  });
});
