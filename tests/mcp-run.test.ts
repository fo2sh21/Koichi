import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compilePrefix } from "../src/context/compiler.ts";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { check } from "../src/gateway/gateway.ts";
import { approvePolicy, loadProjectPolicy } from "../src/gateway/policy.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { loadProjectRegistry } from "../src/runtime/cli-config.ts";
import { applyClientEnvelope, resolveGraphRunSetup } from "../src/runtime/graph-run.ts";
import { mcpOutsideItemsForState, runWithMcpCleanup } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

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

function fakeProvider(): Provider {
  return {
    id: "fake",
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" },
    send() {
      async function* stream(): AsyncIterable<StreamEvent> {
        yield { type: "text", delta: "ok" };
        yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
        yield { type: "finish", reason: "stop" };
      }
      return stream();
    },
  };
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

describe("CLI graph-run MCP wiring", () => {
  test("nothing configured creates no files, no bridge tools, and keeps prompt and version identical", () => {
    const root = tempDir("koichi-mcp-run-none-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const catalog = defaultCatalog();
    const setup = resolveGraphRunSetup({
      catalog,
      mode: "build",
      projectRoot,
      stateDir,
      providerFactory: fakeProvider,
    });
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    expect(setup.execOpts.mcp).toBeUndefined();
    expect(setup.execOpts.registry?.version).toBe(catalog.base.version);
    expect(setup.execOpts.registry?.tools.has("mcp_search")).toBe(false);
    expect(setup.execOpts.registry?.tools.has("mcp_call")).toBe(false);
    expect(compilePrefix(setup.execOpts.registry!)).toEqual(compilePrefix(catalog.base));
    expect(existsSync(join(stateDir, "mcp"))).toBe(false);
    expect(existsSync(stateDir)).toBe(false);
  });

  test("both providerFactory and live branches wire bridge tools and mcp without voiding policy", async () => {
    const root = tempDir("koichi-mcp-run-policy-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;

    const catalog = defaultCatalog();
    const toolsFile = join(root, "tools.json");
    writeJson(toolsFile, [{ name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } }]);
    writeJson(join(projectRoot, ".koichi", "policy.json"), { version: 1, grants: [] });
    writeJson(userPath, {
      providers: {
        dummy: { baseUrl: "http://127.0.0.1:1", apiKey: ["sk", "-", "test"].join(""), model: "m1" },
      },
      provider: "dummy",
    });

    const loadedReg = loadProjectRegistry(catalog, stateDir, projectRoot);
    expect(loadedReg.ok).toBe(true);
    if (!loadedReg.ok) return;
    approvePolicy(stateDir, projectRoot, catalog.base.version);

    writeJson(userPath, {
      providers: {
        dummy: { baseUrl: "http://127.0.0.1:1", apiKey: ["sk", "-", "test"].join(""), model: "m1" },
      },
      provider: "dummy",
      mcp: {
        servers: {
          demo: { command: process.execPath, args: [FIXTURE, "--tools-file", toolsFile] },
        },
      },
    });

    const setupPf = resolveGraphRunSetup({ catalog, mode: "build", projectRoot, stateDir, providerFactory: fakeProvider });
    expect(setupPf.ok).toBe(true);
    if (!setupPf.ok) return;
    try {
      expect(setupPf.execOpts.mcp).toBeDefined();
      expect(setupPf.execOpts.registry?.tools.has("mcp_search")).toBe(true);
      expect(setupPf.execOpts.registry?.tools.has("mcp_call")).toBe(true);
      expect(setupPf.policyIgnored).toBeUndefined();
      expect(setupPf.execOpts.projectGrants).toBeDefined();
    } finally {
      await setupPf.execOpts.mcp?.close();
    }

    approvePolicy(stateDir, projectRoot, loadedReg.registry.version);
    const setupLive = resolveGraphRunSetup({ catalog, mode: "build", projectRoot, stateDir });
    expect(setupLive.ok).toBe(true);
    if (!setupLive.ok) return;
    try {
      expect(setupLive.execOpts.mcp).toBeDefined();
      expect(setupLive.execOpts.registry?.tools.has("mcp_search")).toBe(true);
      expect(setupLive.execOpts.registry?.tools.has("mcp_call")).toBe(true);
      expect(setupLive.policyIgnored).toBeUndefined();
      expect(setupLive.execOpts.projectGrants).toBeDefined();
      const firstVersion = setupLive.execOpts.registry!.version;

      writeJson(toolsFile, [
        { name: "ping", description: "ping", inputSchema: { type: "object", properties: {} } },
        { name: "pong", description: "pong", inputSchema: { type: "object", properties: {} } },
      ]);
      const approvals = new OutsideApprovals(stateDir);
      const item = mcpOutsideItemsForState(stateDir, projectRoot)[0]!;
      approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);
      await setupLive.execOpts.mcp!.search({ server: "demo" }, { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false });

      const setupAfter = resolveGraphRunSetup({ catalog, mode: "build", projectRoot, stateDir });
      expect(setupAfter.ok).toBe(true);
      if (!setupAfter.ok) return;
      try {
        expect(setupAfter.execOpts.registry!.version).toBe(firstVersion);
        expect(setupAfter.policyIgnored).toBeUndefined();
        expect(loadProjectPolicy(stateDir, projectRoot, loadedReg.registry.version).status).toBe("approved");
      } finally {
        await setupAfter.execOpts.mcp?.close();
      }
    } finally {
      await setupLive.execOpts.mcp?.close();
    }
  });

  test("applyClientEnvelope uses allowedToolsIncludes for MCP tools only", () => {
    const manifest: GraphManifestSpec = { version: "1", id: "m1", tier: "direct", entryNodeId: "n1", nodes: [], edges: [] };
    const baseline = { allowedTools: ["read_file", "mcp_call"], maxEffectClass: "opaque" as const, allowOutsideRoot: false };
    const client = { allowedTools: ["read_file", "demo__ping", "write_file"], maxEffectClass: "opaque" as const, allowOutsideRoot: false };
    const out = applyClientEnvelope(manifest, client, baseline, (t) => t === "demo__ping");
    expect(out.planEnvelope?.allowedTools).toEqual(["read_file", "demo__ping"]);
  });

  test("unapproved build envelope defers MCP calls only when allowedTools admits them", () => {
    const root = tempDir("koichi-mcp-run-envelope-");
    const projectRoot = join(root, "project");
    mkdirSync(projectRoot, { recursive: true });
    const base = defaultCatalog().base;
    const mcpTool = {
      name: "demo__ping",
      mcp: { server: "demo", tool: "ping", defHash: "hash-1" },
      description: "ping demo",
      inputSchema: base.tools.get("read_file")!.inputSchema,
      schemaVersion: 1,
      tier: "opaque" as const,
      effectClass: "opaque" as const,
      reversibility: "irreversible" as const,
      taintsOutput: true,
      classifyRange: ["opaque" as const],
      classify: () => ({ effectClass: "opaque" as const, readOnly: false, grantKey: "demo__ping#hash-1", outsideWrite: false, runsProjectCode: false }),
      validate: () => null,
      run: async () => "ok",
    };
    const registry = Object.freeze({ ...base, hidden: (name: string) => (name === "demo__ping" ? mcpTool : undefined) });

    const narrow = check("demo__ping", { path: "a" }, {
      mode: "build",
      envelopeDefersToTable: true,
      projectRoot,
      registry,
      planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "read", allowOutsideRoot: false },
    });
    expect(narrow.verdict).toBe("ask");
    expect(narrow.amendmentRequired).toBe(true);
    expect(narrow.askScope).toBe("amendment");

    const withBridge = check("demo__ping", { path: "a" }, {
      mode: "build",
      envelopeDefersToTable: true,
      projectRoot,
      registry,
      planEnvelope: { allowedTools: ["read_file", "mcp_call"], maxEffectClass: "read", allowOutsideRoot: false },
    });
    expect(withBridge.verdict).toBe("ask");
    expect(withBridge.amendmentRequired).toBeUndefined();
    expect(withBridge.askScope).toBe("always_ask_class");
  });

  test("runWithMcpCleanup aborts and closes server and children on SIGINT", async () => {
    const root = tempDir("koichi-mcp-run-sigint-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    mkdirSync(stateDir, { recursive: true });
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
    const item = mcpOutsideItemsForState(stateDir, projectRoot)[0]!;
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);

    const setup = resolveGraphRunSetup({ catalog: defaultCatalog(), mode: "build", projectRoot, stateDir, providerFactory: fakeProvider });
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;
    let aborted = false;
    await runWithMcpCleanup(setup.execOpts.mcp, async (signal) => {
      await setup.execOpts.mcp!.search({ server: "demo" }, { sessionId: "s1", projectRoot, mayStart: true, acceptClean: false });
      await new Promise<void>((res) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          res();
        });
        process.emit("SIGINT", "SIGINT");
      });
    });
    expect(aborted).toBe(true);
    const serverPid = Number(readFileSync(pidFile, "utf8").trim());
    const childPids = readFileSync(childPidFile, "utf8").trim().split(/\s+/).filter(Boolean).map(Number);
    expect(childPids.length).toBeGreaterThan(0);
    expect(await waitDead(serverPid)).toBe(true);
    for (const cpid of childPids) {
      expect(await waitDead(cpid)).toBe(true);
    }
  });
});
