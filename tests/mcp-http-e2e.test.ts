import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compilePrefix } from "../src/context/compiler.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_SEARCH_TOOL } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { runMcpCommand, type McpCommandIO } from "../src/runtime/mcp-command.ts";
import { loadMcpConfigForProject, openMcpSetForProject, reportMcpWarnings } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { MemoryKeychain, startFakeHttpMcp } from "./mcp-http-fixture.ts";

setDefaultTimeout(20_000);

const dirs: string[] = [];
const envs: Array<{ close(): Promise<void> }> = [];
const savedUserConfig = process.env[USER_CONFIG_ENV];

afterEach(async () => {
  if (savedUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = savedUserConfig;
  for (const env of envs.splice(0).reverse()) await env.close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(approve: boolean) {
  const env = await startFakeHttpMcp();
  envs.push(env);
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-e2e-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(userConfig, JSON.stringify({ mcp: { servers: { api: { url: env.mcpUrl, purpose: "test server" } } } }), "utf8");
  process.env[USER_CONFIG_ENV] = userConfig;
  if (approve) {
    const entry = loadMcpConfigForProject(stateDir, projectRoot, { userPath: userConfig }).servers[0]!;
    new OutsideApprovals(stateDir).approve(entry.item, inspectItem(entry.item, { projectRoot }), {
      clientId: "tester",
      name: "Tester",
      kind: "human",
      scopes: ["admin"],
    });
  }
  return { env, base, stateDir, projectRoot, userConfig };
}

const ctx = (projectRoot: string, mayStart = true) => ({ sessionId: "s1", projectRoot, mayStart, acceptClean: false });

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const io: McpCommandIO = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    interactive: true,
    confirm: async () => true,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

describe("MCP over HTTP end to end", () => {
  test("configured but unused makes no connections", async () => {
    const env = await setup(true);
    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain: new MemoryKeychain(),
    })!;
    try {
      expect(mcp.promptServers()).toEqual([{ name: "api", purpose: "test server" }]);
      expect(mcp.shownInFull()).toEqual([]);
      expect(env.env.mcpRequests).toBe(0);
      expect(env.env.counts).toEqual({ register: 0, token: 0, refresh: 0, revoke: 0 });
    } finally {
      await mcp.close();
    }
  });

  test("an unapproved server makes no connections and asks for approval", async () => {
    const env = await setup(false);
    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain: new MemoryKeychain(),
    })!;
    try {
      const result = await mcp.search({ server: "api" }, ctx(env.projectRoot));
      expect(result).toBe('Server "api" needs approval: search with server set to its name.');
      expect(env.env.mcpRequests).toBe(0);
      expect(env.env.counts.register).toBe(0);
    } finally {
      await mcp.close();
    }
  });

  test("plan mode makes no connections", async () => {
    const env = await setup(true);
    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain: new MemoryKeychain(),
    })!;
    try {
      const result = await mcp.search({ server: "api" }, ctx(env.projectRoot, false));
      expect(result).toContain("cannot be looked up in this mode");
      expect(env.env.mcpRequests).toBe(0);
      expect(env.env.counts.register).toBe(0);
    } finally {
      await mcp.close();
    }
  });

  test("approve, login, search and call work through the checked connection", async () => {
    const env = await setup(true);
    const keychain = new MemoryKeychain();
    const cap = capture();
    const opened: string[] = [];
    const login = await runMcpCommand(["login", "api"], {
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      io: cap.io,
      keychain,
      openBrowser: async (url) => {
        opened.push(url.href);
        await env.env.driveBrowser(url);
      },
    });
    expect(login.exitCode).toBe(0);
    expect(opened).toHaveLength(1);
    expect(env.env.counts.token).toBe(1);

    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain,
    })!;
    try {
      const found = await mcp.search({ server: "api" }, ctx(env.projectRoot));
      expect(found).toContain("api__ping");
      const def = mcp.lookup("api__ping");
      expect(def).toBeDefined();
      expect(def!.effectClass).toBe("external_service");
      const result = await def!.run({ msg: "hi" }, { projectRoot: env.projectRoot, mcp, mcpCall: ctx(env.projectRoot) });
      expect(String(result)).toBe("pong:hi");

      const listCap = capture();
      const listed = await runMcpCommand(["list"], {
        stateDir: env.stateDir,
        projectRoot: env.projectRoot,
        io: listCap.io,
        keychain,
      });
      expect(listed.exitCode).toBe(0);
      expect(listCap.out()).toContain("  host: 127.0.0.1");
      expect(listCap.out()).toContain("  login: logged in");
    } finally {
      await mcp.close();
    }
  });

  test("unattended run without a login skips the server with a warning once and succeeds", async () => {
    const env = await setup(true);
    const mcp = openMcpSetForProject({
      stateDir: env.stateDir,
      projectRoot: env.projectRoot,
      userPath: env.userConfig,
      keychain: new MemoryKeychain(),
    })!;
    const catalog = defaultCatalog();
    const registry = catalog.withMcp(catalog.base, mcp);
    const provider = createStubProvider([
      stubTurn({ calls: [{ id: "tc-1", name: MCP_SEARCH_TOOL, args: { server: "api" } }] }),
      stubTurn({ text: "done" }),
    ]);
    const db = openLog(join(env.base, "runs.db"));
    try {
      const outcome = await runGraph(
        db,
        "run-unattended",
        buildReActGraph({ id: "g-unattended", prompt: "search api", maxIterations: 4 }),
        {
          mode: "build",
          projectRoot: env.projectRoot,
          stateDir: env.stateDir,
          registry,
          mcp,
          provider,
          model: "stub",
          attended: false,
          sessionId: "sess-unattended",
        },
      );
      expect(outcome.status).toBe("succeeded");
      const warnings = mcp.warnings().filter((w) => w.includes('koichi mcp login api'));
      expect(warnings).toHaveLength(1);
      const seen: string[] = [];
      reportMcpWarnings(mcp, (w) => seen.push(w));
      reportMcpWarnings(mcp, (w) => seen.push(w));
      expect(seen.filter((w) => w.includes('koichi mcp login api'))).toHaveLength(1);
      expect(env.env.mcpRequests).toBeGreaterThan(0);
      const events = readRun(db, "run-unattended");
      expect(events.some((e) => e.kind === "run.paused" || e.kind === "action.held")).toBe(false);
      const fed = JSON.stringify(events);
      expect(fed).toContain("was skipped because it needs a login");
    } finally {
      db.close();
      await mcp.close();
    }
  });

  test("with no servers set up the prompt is byte-identical and no state files appear", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-e2e-empty-")));
    dirs.push(base);
    const stateDir = join(base, "state");
    const projectRoot = join(base, "project");
    const userConfig = join(base, "config.json");
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userConfig;
    const mcp = openMcpSetForProject({ stateDir, projectRoot, userPath: userConfig, keychain: null });
    expect(mcp).toBeUndefined();
    const servers = mcp?.promptServers() ?? [];
    expect(compilePrefix(defaultRegistry(), { mcpServers: servers })).toBe(compilePrefix(defaultRegistry()));
    expect(existsSync(stateDir)).toBe(false);
  });
});
