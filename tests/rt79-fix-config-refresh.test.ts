import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { trustFolder, trustedFoldersPath } from "../src/config/folder-trust.ts";
import { openLog } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createSessionMcp, loadMcpConfigForProject, mcpOutsideItemsForState, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };
const TOOLS_A = [{ name: "echo", description: "Echo.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }];
const TOOLS_B = [{ name: "other", description: "Other.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }];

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

function readPid(path: string): number {
  return Number(readFileSync(path, "utf8").trim());
}

function readCalls(logFile: string): Array<Record<string, unknown>> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((m) => m["method"] === "tools/call");
}

function setup(prefix: string) {
  const prev = process.env[USER_CONFIG_ENV];
  const root = mkdtempSync(join(tmpdir(), prefix));
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const userPath = join(root, "config.json");
  const logFile = join(root, "server.log");
  const pidFile = join(root, "server.pid");
  const toolsA = join(root, "toolsA.json");
  const toolsB = join(root, "toolsB.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(toolsA, JSON.stringify(TOOLS_A));
  writeFileSync(toolsB, JSON.stringify(TOOLS_B));
  const writeConfig = (tools: "a" | "b" | "unrelated" | "broken") => {
    if (tools === "broken") {
      writeFileSync(userPath, "{ not json");
      return;
    }
    const demo = {
      command: process.execPath,
      args: [FIXTURE, "--tools-file", tools === "a" || tools === "unrelated" ? toolsA : toolsB, "--pid-file", pidFile],
      env: { MCP_FIXTURE_LOG: logFile },
    };
    const servers: Record<string, unknown> = { demo };
    if (tools === "unrelated") {
      servers["other"] = { command: process.execPath, args: [FIXTURE, "--tools-file", toolsB] };
    }
    writeFileSync(userPath, JSON.stringify({ mcp: { servers } }));
  };
  writeConfig("a");
  process.env[USER_CONFIG_ENV] = userPath;
  const approvals = new OutsideApprovals(stateDir);
  for (const item of mcpOutsideItemsForState(stateDir, projectRoot)) {
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
  }
  return {
    root,
    stateDir,
    projectRoot,
    userPath,
    logFile,
    pidFile,
    writeConfig,
    prev,
  };
}

describe("rt79 fix server settings checked before a call", () => {
  test("a resumed question does not run the old server after its settings changed", async () => {
    const env = setup("rt79-fix-cfg-pause-");
    const db = openLog(join(env.root, "runs.db"));
    let mcp: ReturnType<typeof openMcpSetForProject>;
    try {
      mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot })!;
      const catalog = defaultCatalog();
      const registry = catalog.withMcp(catalog.base, mcp);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] }),
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__echo", arguments: { text: "old-config" } } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const base = { mode: "build" as const, attended: true, projectRoot: env.projectRoot, stateDir: env.stateDir, provider, registry, mcp };
      const manifest = buildReActGraph({
        id: "rt79-fix-cfg-paused",
        prompt: "Call echo.",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const paused = await runGraph(db, "r-cfg", manifest, base);
      expect(paused.status).toBe("paused");
      const pid = readPid(env.pidFile);
      env.writeConfig("b");
      const done = await resumeGraph(db, "r-cfg", { ...base, humanApprovalId: "yes-1" });
      const results = done.events
        .filter((e) => e.kind === "tool.result")
        .map((e) => JSON.parse(e.payload) as { ok?: boolean; error?: string });
      expect(readCalls(env.logFile).length).toBe(0);
      expect(results.some((r) => r.ok === false && /settings changed/i.test(r.error ?? "") && /search for the tool again/i.test(r.error ?? ""))).toBe(true);
      expect(await waitDead(pid)).toBe(true);
    } finally {
      await mcp!.close().catch(() => {});
      db.close();
      if (env.prev === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = env.prev;
      await new Promise((r) => setTimeout(r, 100));
      rmSync(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);

  for (const change of ["target", "unrelated", "broken"] as const) {
    test(`a normal call later in the same run checks the config (${change})`, async () => {
      const env = setup(`rt79-fix-cfg-${change}-`);
      const db = openLog(join(env.root, "runs.db"));
      let mcp: ReturnType<typeof openMcpSetForProject>;
      try {
        mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot })!;
        const catalog = defaultCatalog();
        const registry = catalog.withMcp(catalog.base, mcp);
        let modelTurns = 0;
        const provider = createStubProvider((req) => {
          if (req.toolNames.length === 0) {
            return stubTurn({ text: JSON.stringify({ results: [{ tool: "echo", verdict: "clean", why: "ok" }] }), finish: "stop" });
          }
          const n = modelTurns++;
          if (n === 0) return stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] });
          if (n === 1) return stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__echo", arguments: { text: "first" } } }] });
          if (n === 2) {
            env.writeConfig(change === "target" ? "b" : change);
            return stubTurn({ calls: [{ id: "c2", name: MCP_CALL_TOOL, args: { tool: "demo__echo", arguments: { text: "second" } } }] });
          }
          return stubTurn({ text: "done", finish: "stop" });
        });
        const manifest = buildReActGraph({
          id: `rt79-fix-cfg-${change}`,
          tier: "auto",
          prompt: "Call echo twice.",
          planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
        });
        const out = await runGraph(db, "r-cfg-2", manifest, {
          mode: "build",
          projectRoot: env.projectRoot,
          stateDir: env.stateDir,
          provider,
          registry,
          mcp,
        });
        const pid = readPid(env.pidFile);
        const results = out.events
          .filter((e) => e.kind === "tool.result")
          .map((e) => JSON.parse(e.payload) as { tool?: string; ok?: boolean; error?: string })
          .filter((r) => r.tool === "demo__echo");
        const calls = readCalls(env.logFile);
        if (change === "unrelated") {
          expect(out.status).not.toBe("failed");
          expect(calls.length).toBe(2);
          expect(results.every((r) => r.ok === true)).toBe(true);
          expect(isAlive(pid)).toBe(true);
        } else {
          expect(calls.length).toBe(1);
          expect(results.length).toBe(2);
          expect(results[0]!.ok).toBe(true);
          expect(results[1]!.ok).toBe(false);
          expect(results[1]!.error).toMatch(change === "broken" ? /settings could not be read/i : /settings changed/i);
          expect(results[1]!.error).toMatch(/search for the tool again/i);
          expect(await waitDead(pid)).toBe(true);
        }
      } finally {
        await mcp!.close().catch(() => {});
        db.close();
        if (env.prev === undefined) delete process.env[USER_CONFIG_ENV];
        else process.env[USER_CONFIG_ENV] = env.prev;
        await new Promise((r) => setTimeout(r, 100));
        rmSync(env.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }, 20000);
  }
});

type AnyMcp = NonNullable<ReturnType<typeof openMcpSetForProject>> | ReturnType<typeof createSessionMcp>;

const callCtx = (projectRoot: string) => ({ sessionId: "s1", projectRoot, mayStart: true, acceptClean: false });

function settingsScratch(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const stateDir = join(root, "state");
  const projectRoot = join(root, "project");
  const userPath = join(root, "config.json");
  const toolsA = join(root, "toolsA.json");
  const toolsB = join(root, "toolsB.json");
  const projectDir = join(projectRoot, ".koichi");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  copyFileSync(FIXTURE, join(projectRoot, "server.mjs"));
  writeFileSync(toolsA, JSON.stringify(TOOLS_A));
  writeFileSync(toolsB, JSON.stringify(TOOLS_B));
  const writeUser = (servers: Record<string, unknown>, path = userPath) => {
    writeFileSync(path, JSON.stringify({ mcp: { servers } }));
  };
  const writeProject = (servers: Record<string, unknown>, file = "config.json") => {
    writeFileSync(join(projectDir, file), JSON.stringify({ mcp: { servers } }));
  };
  const server = (toolsFile: string) => ({
    command: process.execPath,
    args: [FIXTURE, "--tools-file", toolsFile],
  });
  const projectServer = (toolsFile: string) => ({
    command: "node",
    args: ["./server.mjs", "--tools-file", toolsFile],
  });
  const load = (path = userPath) => loadMcpConfigForProject(stateDir, projectRoot, { userPath: path, warnings: [] });
  const approveAll = (path = userPath) => {
    const approvals = new OutsideApprovals(stateDir);
    for (const item of mcpOutsideItemsForState(stateDir, projectRoot, path)) {
      approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
    }
  };
  return { root, stateDir, projectRoot, userPath, toolsA, toolsB, writeUser, writeProject, server, projectServer, load, approveAll };
}

async function toolCall(mcp: AnyMcp, tool: string, args: Record<string, unknown>, projectRoot: string): Promise<unknown> {
  const def = mcp.lookup(tool);
  expect(def).toBeDefined();
  return def!.run(args, { projectRoot, mcp, mcpCall: callCtx(projectRoot) });
}

async function toolFailure(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  return new Error("expected the call to fail");
}

describe("rt79 fix settings watch and search", () => {
  test("removing folder trust refuses the next project call and leaves a user server working", async () => {
    const s = settingsScratch("rt79-fix-watch-trust-");
    let session: ReturnType<typeof createSessionMcp> | undefined;
    try {
      s.writeUser({ mine: s.server(s.toolsA) });
      s.writeProject({ theirs: s.projectServer(s.toolsB) });
      s.approveAll();
      trustFolder(s.stateDir, s.projectRoot);
      const config = s.load();
      session = createSessionMcp({ stateDir: s.stateDir, projectRoot: s.projectRoot, config, userPath: s.userPath });
      expect(await session.search({ server: "theirs" }, callCtx(s.projectRoot))).toContain("theirs__other");
      expect(await session.search({ server: "mine" }, callCtx(s.projectRoot))).toContain("mine__echo");
      rmSync(trustedFoldersPath(s.stateDir), { force: true });
      const refused = await session.search({ server: "theirs" }, callCtx(s.projectRoot));
      expect(refused).toMatch(/not trusted|trust/i);
      expect(refused).not.toContain("theirs__other");
      expect(await session.search({ server: "mine" }, callCtx(s.projectRoot))).toContain("mine__echo");
      const err = await toolFailure(toolCall(session, "theirs__other", { text: "x" }, s.projectRoot));
      expect(err.message).toMatch(/not trusted|trust/i);
      expect(await toolCall(session, "mine__echo", { text: "ok" }, s.projectRoot)).toContain("ok");
    } finally {
      await session?.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      rmSync(s.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);

  test("a session sync is not undone by an older cached config", async () => {
    const s = settingsScratch("rt79-fix-watch-sync-");
    let session: ReturnType<typeof createSessionMcp> | undefined;
    try {
      s.writeUser({});
      const initial = s.load();
      session = createSessionMcp({ stateDir: s.stateDir, projectRoot: s.projectRoot, config: initial, userPath: s.userPath });
      const altPath = join(s.root, "alt-config.json");
      s.writeUser({ added: s.server(s.toolsA) }, altPath);
      s.approveAll(altPath);
      const newer = s.load(altPath);
      session.sync(newer);
      expect(await session.search({ server: "added" }, callCtx(s.projectRoot))).toContain("added__echo");
      expect(await toolCall(session, "added__echo", { text: "kept" }, s.projectRoot)).toContain("kept");
    } finally {
      await session?.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      rmSync(s.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);

  test("a session checks the config afresh after its first config was loaded earlier", async () => {
    const s = settingsScratch("rt79-fix-watch-fresh-");
    let session: ReturnType<typeof createSessionMcp> | undefined;
    try {
      s.writeUser({ demo: s.server(s.toolsA) });
      const stale = s.load();
      s.approveAll();
      s.writeUser({ demo: s.server(s.toolsB) });
      s.approveAll();
      session = createSessionMcp({ stateDir: s.stateDir, projectRoot: s.projectRoot, config: stale, userPath: s.userPath });
      const out = await session.search({ server: "demo" }, callCtx(s.projectRoot));
      expect(out).toContain("demo__other");
      expect(out).not.toContain("demo__echo");
    } finally {
      await session?.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      rmSync(s.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);

  test("a changed server is refused on search in one run and says to start a new run", async () => {
    const s = settingsScratch("rt79-fix-watch-search-open-");
    let mcp: ReturnType<typeof openMcpSetForProject> | undefined;
    try {
      s.writeUser({ demo: s.server(s.toolsA) });
      s.approveAll();
      mcp = openMcpSetForProject({ stateDir: s.stateDir, projectRoot: s.projectRoot, userPath: s.userPath })!;
      expect(await mcp.search({ server: "demo" }, callCtx(s.projectRoot))).toContain("demo__echo");
      s.writeUser({ demo: s.server(s.toolsB) });
      const out = await mcp.search({ server: "demo" }, callCtx(s.projectRoot));
      expect(out).toMatch(/settings changed/i);
      expect(out).toMatch(/start a new run/i);
      expect(out).not.toContain("demo__echo");
      expect(out).not.toContain("demo__other");
    } finally {
      await mcp?.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      rmSync(s.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);

  test("a session search moves to the new definition after the config changes", async () => {
    const s = settingsScratch("rt79-fix-watch-session-search-");
    let session: ReturnType<typeof createSessionMcp> | undefined;
    try {
      s.writeUser({ demo: s.server(s.toolsA) });
      s.approveAll();
      session = createSessionMcp({ stateDir: s.stateDir, projectRoot: s.projectRoot, config: s.load(), userPath: s.userPath });
      expect(await session.search({ server: "demo" }, callCtx(s.projectRoot))).toContain("demo__echo");
      s.writeUser({ demo: s.server(s.toolsB) });
      s.approveAll();
      const out = await session.search({ server: "demo" }, callCtx(s.projectRoot));
      expect(out).toContain("demo__other");
      expect(out).not.toContain("demo__echo");
    } finally {
      await session?.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      rmSync(s.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);

  test("a search without a server name leaves out only the changed server with a note", async () => {
    const s = settingsScratch("rt79-fix-watch-search-all-");
    let mcp: ReturnType<typeof openMcpSetForProject> | undefined;
    try {
      s.writeUser({ demo: s.server(s.toolsA), other: s.server(s.toolsA) });
      s.approveAll();
      mcp = openMcpSetForProject({ stateDir: s.stateDir, projectRoot: s.projectRoot, userPath: s.userPath })!;
      const before = await mcp.search({ query: "echo" }, callCtx(s.projectRoot));
      expect(before).toContain("demo__echo");
      expect(before).toContain("other__echo");
      s.writeUser({ demo: s.server(s.toolsB), other: s.server(s.toolsA) });
      const after = await mcp.search({ query: "echo" }, callCtx(s.projectRoot));
      expect(after).toContain("other__echo");
      expect(after).not.toContain("demo__echo");
      expect(after).not.toContain("demo__other");
      expect(after).toMatch(/demo:.*start a new run/i);
    } finally {
      await mcp?.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      rmSync(s.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);

  test("an unreadable project config does not stop user and local servers", async () => {
    const s = settingsScratch("rt79-fix-watch-layer-ok-");
    let mcp: ReturnType<typeof openMcpSetForProject> | undefined;
    try {
      s.writeUser({ mine: s.server(s.toolsA) });
      s.writeProject({ localone: s.projectServer(s.toolsB) }, "config.local.json");
      s.approveAll();
      mcp = openMcpSetForProject({ stateDir: s.stateDir, projectRoot: s.projectRoot, userPath: s.userPath })!;
      expect(await mcp.search({ server: "mine" }, callCtx(s.projectRoot))).toContain("mine__echo");
      s.writeProject({});
      writeFileSync(join(s.projectRoot, ".koichi", "config.json"), "{ not json");
      expect(await mcp.search({ server: "mine" }, callCtx(s.projectRoot))).toContain("mine__echo");
      expect(await mcp.search({ server: "localone" }, callCtx(s.projectRoot))).toContain("localone__other");
      expect(await toolCall(mcp, "mine__echo", { text: "still" }, s.projectRoot)).toContain("still");
    } finally {
      await mcp?.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      rmSync(s.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);

  test("a broken user config makes a project server refused because a user server could override it", async () => {
    const s = settingsScratch("rt79-fix-watch-layer-bad-");
    let seed: ReturnType<typeof openMcpSetForProject> | undefined;
    let mcp: ReturnType<typeof openMcpSetForProject> | undefined;
    try {
      s.writeUser({});
      s.writeProject({ theirs: s.projectServer(s.toolsA) });
      s.approveAll();
      seed = openMcpSetForProject({ stateDir: s.stateDir, projectRoot: s.projectRoot, userPath: s.userPath })!;
      expect(await seed.search({ server: "theirs" }, callCtx(s.projectRoot))).toContain("theirs__echo");
      await seed.close();
      seed = undefined;
      writeFileSync(s.userPath, "{ not json");
      mcp = openMcpSetForProject({ stateDir: s.stateDir, projectRoot: s.projectRoot, userPath: s.userPath })!;
      const out = await mcp.search({ server: "theirs" }, callCtx(s.projectRoot));
      expect(out).toMatch(/settings could not be read/i);
      expect(out).toMatch(/start a new run/i);
      expect(out).not.toContain("theirs__echo");
      const err = await toolFailure(toolCall(mcp, "theirs__echo", { text: "x" }, s.projectRoot));
      expect(err.message).toMatch(/settings could not be read/i);
    } finally {
      await seed?.close().catch(() => {});
      await mcp?.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      rmSync(s.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20000);
});
