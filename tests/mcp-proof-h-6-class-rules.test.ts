import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import type { MergedPermissions, PermSource } from "../src/gateway/permissions/config.ts";
import type { PermCategory } from "../src/gateway/permissions/categories.ts";
import type { PermMode, PermTable } from "../src/gateway/permissions/decide.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { mcpOutsideItemsForState, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const SERVER_FIXTURE = resolve(import.meta.dir, "fixtures/mcp/server.mjs");
const HUMAN_ADMIN = { clientId: "human-1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
const prevUserConfig = process.env[USER_CONFIG_ENV];
const prevLogPath = process.env["PROOF_H6_LOG"];

const ALL_CATEGORIES: readonly PermCategory[] = [
  "readProject",
  "writeProject",
  "irreversible",
  "readOutside",
  "writeOutside",
  "cmdReadOnly",
  "cmd",
  "cmdRisky",
  "network",
  "publish",
  "system",
  "harnessConfig",
];

function allAllowPermissions(): MergedPermissions {
  const row = Object.fromEntries(ALL_CATEGORIES.map((c) => [c, "allow"])) as Record<PermCategory, "allow">;
  const srcRow = Object.fromEntries(ALL_CATEGORIES.map((c) => [c, "global"])) as Record<PermCategory, PermSource>;
  const modes: readonly PermMode[] = ["plan", "build", "smart", "auto"];
  return {
    table: Object.fromEntries(modes.map((m) => [m, { ...row }])) as PermTable,
    source: Object.fromEntries(modes.map((m) => [m, { ...srcRow }])) as Record<PermMode, Record<PermCategory, PermSource>>,
  };
}

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2));
}

function readCalls(logFile: string, toolName?: string): Array<{ method: string; params?: { name?: string } }> {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; params?: { name?: string } })
    .filter((msg) => msg.method === "tools/call" && (toolName === undefined || msg.params?.name === toolName));
}

function scriptProvider(
  steps: Array<{ name: string; args: Record<string, unknown> }>,
  reviewerText = JSON.stringify({ verdict: "hold", reason: "needs person" }),
): Provider & { defCheckCalls: number; reviewerCalls: number; modelCalls: number } {
  let i = 0;
  const p = {
    id: "fake",
    defCheckCalls: 0,
    reviewerCalls: 0,
    modelCalls: 0,
    capabilities: { streaming: true, streamingToolCalls: true, passBack: "none" as const },
    send(req: Parameters<Provider["send"]>[0]) {
      if (req.toolNames.length === 0) {
        const bodyText = JSON.stringify(req.body.messages ?? []);
        const isDefCheck = bodyText.includes("<tools>");
        if (isDefCheck) p.defCheckCalls++;
        else p.reviewerCalls++;
        const text = isDefCheck ? JSON.stringify({ tools: [] }) : reviewerText;
        async function* check(): AsyncIterable<StreamEvent> {
          yield { type: "text", delta: text };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "stop" };
        }
        return check();
      }
      p.modelCalls++;
      const call = steps[i++];
      async function* stream(): AsyncIterable<StreamEvent> {
        if (call) {
          yield { type: "tool_call", index: 0, id: `tc-${i}`, name: call.name, args: call.args };
          yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
          yield { type: "finish", reason: "tool_calls" };
          return;
        }
        yield { type: "text", delta: "done" };
        yield { type: "usage", usage: { inputTokens: 1, outputTokens: 1 } };
        yield { type: "finish", reason: "stop" };
      }
      return stream();
    },
  };
  return p;
}

afterEach(() => {
  if (prevUserConfig === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = prevUserConfig;
  if (prevLogPath === undefined) delete process.env["PROOF_H6_LOG"];
  else process.env["PROOF_H6_LOG"] = prevLogPath;
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("proof item 6: class rules do not bypass MCP asks; exact name rules do", () => {
  test("opaque rule and all-allow permission table still stop MCP calls in build and smart", async () => {
    const root = tempDir("koichi-h6-class-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const toolsFile = join(root, "tools.json");
    const logFile = join(root, "class.log");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;
    process.env["PROOF_H6_LOG"] = logFile;

    writeJson(toolsFile, [
      {
        name: "echo",
        description: "echo text",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    ]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [SERVER_FIXTURE, "--tools-file", toolsFile],
            env: { MCP_FIXTURE_LOG: "${PROOF_H6_LOG}" },
          },
        },
      },
    });
    const approvals = new OutsideApprovals(stateDir);
    const item = mcpOutsideItemsForState(stateDir, projectRoot)[0]!;
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);

    const catalog = defaultCatalog();
    const mcp = openMcpSetForProject({ stateDir, projectRoot, userPath })!;
    const db = openLog(join(stateDir, "runs.db"));
    try {
      await mcp.search({ server: "demo" }, { sessionId: "seed", projectRoot, mayStart: true, acceptClean: false });
      const registry = catalog.withMcp(catalog.base, mcp);
      const manifest = buildReActGraph({
        id: "h6-class",
        prompt: "echo",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });

      // Build mode: paused, 0 tools/call logged.
      const buildProvider = scriptProvider([
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "blocked-build" } } },
      ]);
      const buildOut = await runGraph(db, "r-h6-build", manifest, {
        mode: "build",
        attended: true,
        projectRoot,
        stateDir,
        provider: buildProvider,
        registry,
        mcp,
        approvalsAllow: ["opaque"],
        permissions: allAllowPermissions(),
      });
      expect(buildOut.status).toBe("paused");
      expect(readCalls(logFile, "echo")).toHaveLength(0);

      // Smart mode: goes to reviewer (hold), not auto-allowed; 0 tools/call logged.
      const smartProvider = scriptProvider([
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "blocked-smart" } } },
      ]);
      const smartOut = await runGraph(db, "r-h6-smart", manifest, {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot,
        stateDir,
        provider: smartProvider,
        registry,
        mcp,
        model: "m",
        approvalsAllow: ["opaque"],
        permissions: allAllowPermissions(),
      });
      expect(smartOut.status).toBe("paused");
      expect(smartProvider.reviewerCalls).toBeGreaterThanOrEqual(1);
      expect(readCalls(logFile, "echo")).toHaveLength(0);
    } finally {
      await mcp.close();
      db.close();
    }
  }, 15000);

  test("exact tool name rule lets that tool through in build and smart while other tools still ask", async () => {
    const root = tempDir("koichi-h6-exact-");
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const userPath = join(root, "config.json");
    const toolsFile = join(root, "tools.json");
    const logFile = join(root, "exact.log");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    process.env[USER_CONFIG_ENV] = userPath;
    process.env["PROOF_H6_LOG"] = logFile;

    writeJson(toolsFile, [
      {
        name: "echo",
        description: "echo text",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
      {
        name: "other",
        description: "other tool",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      },
    ]);
    writeJson(userPath, {
      mcp: {
        servers: {
          demo: {
            command: process.execPath,
            args: [SERVER_FIXTURE, "--tools-file", toolsFile],
            env: { MCP_FIXTURE_LOG: "${PROOF_H6_LOG}" },
          },
        },
      },
    });
    const approvals = new OutsideApprovals(stateDir);
    const item = mcpOutsideItemsForState(stateDir, projectRoot)[0]!;
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN_ADMIN);

    const catalog = defaultCatalog();
    const mcp = openMcpSetForProject({ stateDir, projectRoot, userPath })!;
    const db = openLog(join(stateDir, "runs.db"));
    try {
      await mcp.search({ server: "demo" }, { sessionId: "seed", projectRoot, mayStart: true, acceptClean: false });
      const registry = catalog.withMcp(catalog.base, mcp);
      const manifest = buildReActGraph({
        id: "h6-exact",
        prompt: "run",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });

      // Exact rule lets demo__echo through in build without asking.
      const buildEcho = scriptProvider([
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "ok-build" } } },
      ]);
      const buildEchoOut = await runGraph(db, "r-h6-exact-build", manifest, {
        mode: "build",
        attended: true,
        projectRoot,
        stateDir,
        provider: buildEcho,
        registry,
        mcp,
        approvalsAllow: ["demo__echo"],
      });
      const buildApproved = buildEchoOut.events
        .filter((e) => e.kind === "tool.approved")
        .map((e) => JSON.parse(e.payload) as { tool?: string; autoApprovedBy?: string });
      expect(buildApproved.some((a) => a.tool === "demo__echo" && a.autoApprovedBy === "demo__echo")).toBe(true);
      expect(readCalls(logFile, "echo")).toHaveLength(1);

      // Exact rule lets demo__echo through in smart without calling reviewer.
      const smartEcho = scriptProvider([
        { name: "mcp_call", args: { tool: "demo__echo", arguments: { text: "ok-smart" } } },
      ]);
      const smartEchoOut = await runGraph(db, "r-h6-exact-smart", manifest, {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot,
        stateDir,
        provider: smartEcho,
        registry,
        mcp,
        model: "m",
        approvalsAllow: ["demo__echo"],
      });
      const smartApproved = smartEchoOut.events
        .filter((e) => e.kind === "tool.approved")
        .map((e) => JSON.parse(e.payload) as { tool?: string; autoApprovedBy?: string });
      expect(smartApproved.some((a) => a.tool === "demo__echo" && a.autoApprovedBy === "demo__echo")).toBe(true);
      expect(smartEcho.reviewerCalls).toBe(0);
      expect(readCalls(logFile, "echo")).toHaveLength(2);

      // Other tool on the same server still asks; 0 tools/call logged for it.
      const buildOther = scriptProvider([
        { name: "mcp_call", args: { tool: "demo__other", arguments: { text: "no" } } },
      ]);
      const buildOtherOut = await runGraph(db, "r-h6-other-build", manifest, {
        mode: "build",
        attended: true,
        projectRoot,
        stateDir,
        provider: buildOther,
        registry,
        mcp,
        approvalsAllow: ["demo__echo", "opaque"],
        permissions: allAllowPermissions(),
      });
      expect(buildOtherOut.status).toBe("paused");
      const otherPaused = buildOtherOut.events
        .filter((e) => e.kind === "run.paused")
        .map((e) => JSON.parse(e.payload) as { tool?: string });
      expect(otherPaused.some((p) => p.tool === "demo__other")).toBe(true);
      expect(readCalls(logFile, "other")).toHaveLength(0);
    } finally {
      await mcp.close();
      db.close();
    }
  }, 15000);
});
