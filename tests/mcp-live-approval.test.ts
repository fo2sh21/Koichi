import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../src/core/state-dir.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { createMcpConnections, type McpConnections } from "../src/mcp/connections.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import type { McpCallContext } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem, type OutsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

setDefaultTimeout(30_000);

const FIXTURE = join(import.meta.dir, "fixtures", "mcp", "server.mjs");
const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const closers: Array<() => Promise<void>> = [];
let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-live-approval-")));
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

interface Scratch {
  dir: string;
  project: string;
  stateDir: string;
  script: string;
  approvals: OutsideApprovals;
  launcher: OutsideLauncher;
  store: ReturnType<typeof openDefinitionStore>;
  conn: McpConnections;
}

function scratch(): Scratch {
  const dir = mkdtempSync(join(base, "t-"));
  const project = join(dir, "project");
  const stateDir = join(dir, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  const script = join(project, "server.mjs");
  copyFileSync(FIXTURE, script);
  const approvals = new OutsideApprovals(stateDir);
  const launcher = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
  closers.push(() => launcher.close());
  const store = openDefinitionStore(stateDir);
  const conn = createMcpConnections({ projectRoot: project, approvals, launcher, store });
  closers.push(() => conn.close());
  return { dir, project, stateDir, script, approvals, launcher, store, conn };
}

function serverItem(project: string, name: string, args: string[]): OutsideItem {
  return outsideItem("mcp-server", name, { command: "node", args }, { layer: "user", definedIn: "config.json" });
}

function ctx(project: string, sessionId = "s1"): McpCallContext {
  return { sessionId, projectRoot: project, mayStart: true, acceptClean: false };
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

async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  }
  return new Error("no failure");
}

describe("a running server stays approved while only data files change", () => {
  test("rewriting existing and missing data files keeps three calls and a search working, and the next start asks again", async () => {
    const { project, stateDir, script, approvals, launcher, store } = scratch();
    const existingLog = join(project, "existing.log");
    const missingPid = join(project, "missing.pid");
    writeFileSync(existingLog, '{"old":true}\n');
    const name = "data";
    const item = serverItem(project, name, [script, "--log", existingLog, "--pid-file", missingPid]);
    const before = inspectItem(item, { projectRoot: project });
    expect(typeof before.codeHash).toBe("string");
    approvals.approve(item, before, HUMAN);
    const mcp = createMcpSet({
      config: { servers: [{ item }], showInFull: [], errors: [] },
      stateDir,
      projectRoot: project,
      approvals,
      launcher,
      store,
      allowed: openAllowedTools(stateDir),
    });
    closers.push(() => mcp.close());
    const callCtx = ctx(project);

    const listed = await mcp.search({ server: name }, callCtx);
    expect(listed).toContain(`${name}__echo`);
    expect(listed).not.toContain("needs approval");
    const def = mcp.lookup(`${name}__echo`)!;
    const texts: string[] = [];
    const pids: number[] = [];
    for (const text of ["one", "two", "three"]) {
      const out = String(await def.run({ text }, { projectRoot: project, mcp, mcpCall: callCtx }));
      texts.push(out);
      pids.push(parsePid(out));
    }
    expect(new Set(pids).size).toBe(1);
    expect(texts[0]).toContain("one");
    expect(texts[2]).toContain("three");
    expect(readFileSync(existingLog, "utf8")).not.toBe('{"old":true}\n');
    expect(Number(readFileSync(missingPid, "utf8").trim())).toBe(pids[0]);
    const again = await mcp.search({ server: name }, callCtx);
    expect(again).toContain(`${name}__echo`);
    expect(again).not.toContain("needs approval");
    const after = inspectItem(item, { projectRoot: project });
    expect(after.hash).not.toBe(before.hash);
    expect(after.codeHash).toBe(before.codeHash);

    await mcp.stopSession("s1");
    expect(await gone(pids[0]!)).toBe(true);
    const logBefore = readFileSync(existingLog, "utf8");
    const next = await mcp.search({ server: name }, callCtx);
    expect(next).toContain("needs approval");
    expect(readFileSync(existingLog, "utf8")).toBe(logBefore);
  });
});

describe("what still stops a running server", () => {
  test("a changed script stops it and the next call needs approval", async () => {
    const { project, script, approvals, conn } = scratch();
    const name = "scripted";
    const item = serverItem(project, name, [script]);
    approvals.approve(item, inspectItem(item, { projectRoot: project }), HUMAN);
    const { client } = await conn.ensureClient({ item }, ctx(project));
    const pid = parsePid((await client.call("echo", { text: "hi" })).text);
    expect(isPidAlive(pid)).toBe(true);
    appendFileSync(script, "\n// changed on disk\n");
    expect(conn.refreshApproval({ item }, project)).toBeNull();
    expect(await gone(pid, 1_500)).toBe(true);
    const err = await failure(conn.ensureClient({ item }, ctx(project)));
    expect(err.message).toContain("needs approval");
  });

  test("removing the approval while live stops it at once", async () => {
    const { project, script, approvals, conn } = scratch();
    const name = "removed";
    const item = serverItem(project, name, [script]);
    approvals.approve(item, inspectItem(item, { projectRoot: project }), HUMAN);
    const { client } = await conn.ensureClient({ item }, ctx(project));
    const pid = parsePid((await client.call("echo", { text: "hi" })).text);
    approvals.remove("mcp-server", name);
    expect(await gone(pid, 2_000)).toBe(true);
    expect(conn.refreshApproval({ item })).toBeNull();
  });

  test("removing the approval during the start stops it and refuses the client", async () => {
    const { project, script, approvals, conn } = scratch();
    const name = "removed-starting";
    const pidFile = join(project, "starting.pid");
    const item = serverItem(project, name, [script, "--pid-file", pidFile, "--discover-delay-ms", "600"]);
    approvals.approve(item, inspectItem(item, { projectRoot: project }), HUMAN);
    const startPromise = conn.ensureClient({ item }, ctx(project));
    const pid = Number(await waitForText(pidFile));
    approvals.remove("mcp-server", name);
    const err = await failure(startPromise);
    expect(err).toBeDefined();
    expect(await gone(pid, 2_000)).toBe(true);
  });

  test("a changed definition stops the live server", async () => {
    const { project, script, approvals, conn } = scratch();
    const name = "defined";
    const item = serverItem(project, name, [script]);
    approvals.approve(item, inspectItem(item, { projectRoot: project }), HUMAN);
    const { client } = await conn.ensureClient({ item }, ctx(project));
    const pid = parsePid((await client.call("echo", { text: "hi" })).text);
    const changed = serverItem(project, name, [script, "--instructions", "changed"]);
    expect(conn.refreshApproval({ item: changed }, project)).toBeNull();
    expect(await gone(pid, 1_500)).toBe(true);
  });

  test("approving changed data keeps the old server running, and taking the approval back stops it", async () => {
    const { project, script, approvals, conn } = scratch();
    const name = "replaced";
    const logFile = join(project, "replaced.log");
    writeFileSync(logFile, '{"old":true}\n');
    const item = serverItem(project, name, [script, "--log", logFile]);
    const before = inspectItem(item, { projectRoot: project });
    approvals.approve(item, before, HUMAN);
    const { client } = await conn.ensureClient({ item }, ctx(project));
    const pid = parsePid((await client.call("echo", { text: "hi" })).text);
    const now = inspectItem(item, { projectRoot: project });
    expect(now.hash).not.toBe(before.hash);
    expect(now.codeHash).toBe(before.codeHash);
    approvals.approve(item, now, HUMAN);
    await Bun.sleep(200);
    expect(isPidAlive(pid)).toBe(true);
    const again = await conn.ensureClient({ item }, ctx(project));
    const againPid = parsePid((await again.client.call("echo", { text: "still" })).text);
    expect(againPid).toBe(pid);
    approvals.remove("mcp-server", name);
    expect(await gone(pid, 2_500)).toBe(true);
    expect(conn.refreshApproval({ item }, project)).toBeNull();
  });

  test("two projects' different db servers with one name are both approved, run and restart independently", async () => {
    const dir = mkdtempSync(join(base, "two-projects-"));
    const stateDir = join(dir, "state");
    mkdirSync(stateDir);
    const projectA = join(dir, "project-a");
    const projectB = join(dir, "project-b");
    mkdirSync(projectA);
    mkdirSync(projectB);
    copyFileSync(FIXTURE, join(projectA, "server.mjs"));
    copyFileSync(FIXTURE, join(projectB, "server.mjs"));
    const itemA = outsideItem(
      "mcp-server",
      "db",
      { command: "node", args: ["./server.mjs", "--instructions", "project A"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot: projectA },
    );
    const itemB = outsideItem(
      "mcp-server",
      "db",
      { command: "node", args: ["./server.mjs", "--instructions", "project B"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot: projectB },
    );
    const approvals = new OutsideApprovals(stateDir);
    const seenA = inspectItem(itemA, { projectRoot: projectA });
    const seenB = inspectItem(itemB, { projectRoot: projectB });
    expect(seenA.hash).not.toBe(seenB.hash);
    approvals.approve(itemA, seenA, HUMAN);
    const launcherA = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
    closers.push(() => launcherA.close());
    const launcherB = new OutsideLauncher({ stateDir, approvals, recheckMs: 50 });
    closers.push(() => launcherB.close());
    const connA = createMcpConnections({ projectRoot: projectA, approvals, launcher: launcherA, store: openDefinitionStore(stateDir) });
    closers.push(() => connA.close());
    const connB = createMcpConnections({ projectRoot: projectB, approvals, launcher: launcherB, store: openDefinitionStore(stateDir) });
    closers.push(() => connB.close());

    const firstA = await connA.ensureClient({ item: itemA }, ctx(projectA, "sa"));
    const pidA = parsePid((await firstA.client.call("echo", { text: "a" })).text);
    approvals.approve(itemB, seenB, HUMAN);
    const firstB = await connB.ensureClient({ item: itemB }, ctx(projectB, "sb"));
    const pidB = parsePid((await firstB.client.call("echo", { text: "b" })).text);
    expect(pidA).not.toBe(pidB);
    await Bun.sleep(200);
    expect(isPidAlive(pidA)).toBe(true);
    expect(isPidAlive(pidB)).toBe(true);
    expect(connA.refreshApproval({ item: itemA }, projectA)).toBe(seenA.hash);
    expect(connB.refreshApproval({ item: itemB }, projectB)).toBe(seenB.hash);

    await connA.stopSession("sa");
    expect(await gone(pidA, 2_500)).toBe(true);
    const secondA = await connA.ensureClient({ item: itemA }, ctx(projectA, "sa"));
    const pidA2 = parsePid((await secondA.client.call("echo", { text: "a again" })).text);
    expect(pidA2).not.toBe(pidA);
    expect(isPidAlive(pidA2)).toBe(true);
    expect(isPidAlive(pidB)).toBe(true);

    await connB.stopSession("sb");
    expect(await gone(pidB, 2_500)).toBe(true);
    const secondB = await connB.ensureClient({ item: itemB }, ctx(projectB, "sb"));
    const pidB2 = parsePid((await secondB.client.call("echo", { text: "b again" })).text);
    expect(pidB2).not.toBe(pidB);
    expect(isPidAlive(pidB2)).toBe(true);
    expect(isPidAlive(pidA2)).toBe(true);
  });

  test("a changed -r file stops the live server", async () => {
    const { project, script, approvals, conn } = scratch();
    const name = "required";
    const flagFile = join(project, "flag.cjs");
    writeFileSync(flagFile, "module.exports = {};\n");
    const item = serverItem(project, name, ["-r", flagFile, script]);
    approvals.approve(item, inspectItem(item, { projectRoot: project }), HUMAN);
    const { client } = await conn.ensureClient({ item }, ctx(project));
    const pid = parsePid((await client.call("echo", { text: "hi" })).text);
    appendFileSync(flagFile, "\n// changed loader file\n");
    expect(conn.refreshApproval({ item }, project)).toBeNull();
    expect(await gone(pid, 1_500)).toBe(true);
  });
});

describe("the code hash covers files that hold code, never data", () => {
  test("loader, config and script files count; data files and a missing data file do not", () => {
    const dir = mkdtempSync(join(base, "code-"));
    const project = join(dir, "project");
    mkdirSync(project);
    const files: Record<string, string> = {
      "main.mjs": "console.log('main');\n",
      "pre.mjs": "export {};\n",
      "settings.json": "{}\n",
      "data.json": "{}\n",
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(project, name), text);
    const item = outsideItem(
      "mcp-server",
      "classified",
      { command: "node", args: ["--import", "./pre.mjs", "--config", "./settings.json", "./main.mjs", "--data", "./data.json"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
    );
    for (const file of ["pre.mjs", "settings.json", "main.mjs"]) {
      const before = inspectItem(item, { projectRoot: project });
      writeFileSync(join(project, file), `${files[file]!}// changed\n`);
      const after = inspectItem(item, { projectRoot: project });
      expect(after.hash).not.toBe(before.hash);
      expect(after.codeHash).not.toBe(before.codeHash);
      writeFileSync(join(project, file), files[file]!);
    }
    const beforeData = inspectItem(item, { projectRoot: project });
    writeFileSync(join(project, "data.json"), '{"changed":true}\n');
    const afterData = inspectItem(item, { projectRoot: project });
    expect(afterData.hash).not.toBe(beforeData.hash);
    expect(afterData.codeHash).toBe(beforeData.codeHash);

    const missing = outsideItem(
      "mcp-server",
      "late-code",
      { command: "node", args: ["--require", "late", "./main.mjs", "--data", "./late-data.json"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
    );
    const absent = inspectItem(missing, { projectRoot: project });
    writeFileSync(join(project, "late-data.json"), "{}");
    const dataAppeared = inspectItem(missing, { projectRoot: project });
    expect(dataAppeared.codeHash).toBe(absent.codeHash);
    expect(dataAppeared.hash).not.toBe(absent.hash);
    writeFileSync(join(project, "late.js"), "module.exports = {};\n");
    const codeAppeared = inspectItem(missing, { projectRoot: project });
    expect(codeAppeared.codeHash).not.toBe(absent.codeHash);
  });

  test("the running check skips data files and still sees changed code", () => {
    const project = mkdtempSync(join(base, "skip-data-"));
    writeFileSync(join(project, "main.mjs"), "// one\n");
    writeFileSync(join(project, "data.db"), "rows");
    const item = outsideItem(
      "mcp-server",
      "skip-data",
      { command: "node", args: ["./main.mjs", "--db", "./data.db"] },
      { layer: "project", definedIn: ".koichi/config.json", projectRoot: project },
    );
    const full = inspectItem(item, { projectRoot: project });
    const codeFileCache = new Map<string, { signature: string; digest: string }>();
    const live = inspectItem(item, { projectRoot: project, codeFileCache });
    expect(Object.keys(full.parts)).toContain("file data.db");
    expect(Object.keys(live.parts)).not.toContain("file data.db");
    expect(live.codeHash).toBe(full.codeHash);
    writeFileSync(join(project, "main.mjs"), "// two, longer\n");
    expect(inspectItem(item, { projectRoot: project, codeFileCache }).codeHash).not.toBe(full.codeHash);
  });

  test("a local package path counts as code", () => {
    const dir = mkdtempSync(join(base, "local-pkg-"));
    const project = join(dir, "project");
    const bin = join(dir, "bin");
    const pkg = join(dir, "local-pkg");
    mkdirSync(project);
    mkdirSync(bin);
    mkdirSync(pkg);
    writeFileSync(join(pkg, "index.js"), "module.exports = 1;\n");
    writeFileSync(join(bin, "stub.js"), "// stub\n");
    const ext = process.platform === "win32" ? ".cmd" : "";
    const stub = process.platform === "win32" ? `@echo off\nnode "%~dp0\\stub.js" %*\n` : "#!/bin/sh\nexit 0\n";
    writeFileSync(join(bin, `npx${ext}`), stub, { mode: 0o755 });
    const item = outsideItem("mcp-server", "local", { command: "npx", args: ["-y", pkg] }, { layer: "user", definedIn: "config.json" });
    const before = inspectItem(item, { projectRoot: project, env: { ...process.env, PATH: [bin, process.env.PATH ?? ""].join(process.platform === "win32" ? ";" : ":") } });
    writeFileSync(join(pkg, "index.js"), "module.exports = 2;\n");
    const after = inspectItem(item, { projectRoot: project, env: { ...process.env, PATH: [bin, process.env.PATH ?? ""].join(process.platform === "win32" ? ";" : ":") } });
    expect(typeof before.codeHash).toBe("string");
    expect(after.codeHash).not.toBe(before.codeHash);
    expect(after.hash).not.toBe(before.hash);
  });
});
