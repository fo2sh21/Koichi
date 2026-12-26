import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { withMcpHidden } from "../src/graph/engine/mcp-registry.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry, getTool } from "../src/tools/registry.ts";

const dirs: string[] = [];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lma-mcp-shown-"));
  dirs.push(dir);
  const root = join(dir, "proj");
  const stateDir = join(dir, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const db = openLog(join(dir, "runs.db"));
  return { root, stateDir, db };
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeBridgeRegistry() {
  const search: ToolDef = {
    name: MCP_SEARCH_TOOL,
    description: "Search MCP tools.",
    inputSchema: z.strictObject({ query: z.string().optional(), server: z.string().optional() }),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    taintsOutput: true,
    validate: () => null,
    run: async () => "ok",
  };
  const call: ToolDef = {
    name: MCP_CALL_TOOL,
    description: "Call MCP tool.",
    inputSchema: z.strictObject({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) }),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    validate: () => null,
    run: async () => "never",
  };
  return createRegistry([...defaultRegistry().tools.values(), search, call]);
}

function makeMcpTool(name: string, defHash: string, onRun: (args: unknown) => unknown): ToolDef {
  const [server, tool] = name.split("__");
  return {
    name,
    mcp: { server: server!, tool: tool!, defHash },
    description: "List issues from GitHub.",
    inputSchema: z.strictObject({ repo: z.string(), limit: z.number().optional() }),
    schemaVersion: 1,
    tier: "opaque",
    effectClass: "opaque",
    reversibility: "irreversible",
    taintsOutput: true,
    classifyRange: ["opaque"],
    classify: () => ({
      effectClass: "opaque",
      readOnly: false,
      grantKey: `${name}#${defHash}`,
      outsideWrite: false,
      runsProjectCode: false,
    }),
    validate: () => null,
    run: async (args) => onRun(args),
  };
}

describe("MCP hidden lookup and shownInFull", () => {
  test("withMcpHidden exposes lookup via getTool without changing version or tools", () => {
    const base = makeBridgeRegistry();
    const tool = makeMcpTool("github__list_issues", "h1", () => "ok");
    const mcp: McpSet = {
      promptServers: () => [],
      lookup: (name) => (name === tool.name ? tool : undefined),
      shownInFull: () => [tool],
      rewrite: () => ({ ok: false, message: "no" }),
      search: async () => "ok",
      toolState: () => undefined,
      accept: () => true,
      itemNeedingApproval: () => undefined,
      items: () => [],
      stopSession: async () => {},
      close: async () => {},
    };
    const wrapped = withMcpHidden(base, mcp);
    expect(wrapped.version).toBe(base.version);
    expect(wrapped.tools.size).toBe(base.tools.size);
    expect(wrapped.tools.has(tool.name)).toBe(false);
    expect(getTool(wrapped, tool.name)).toBe(tool);
    expect(withMcpHidden(base, mcp)).toBe(wrapped);
  });

  test("shownInFull is added once at run start, keeps registry version unchanged, and corrects args on direct call", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const registry = makeBridgeRegistry();
      const origVersion = registry.version;
      const calls: unknown[] = [];
      let shownCalls = 0;
      const tool = makeMcpTool("github__list_issues", "h1", (args) => {
        calls.push(args);
        return { ok: true };
      });
      const mcp: McpSet = {
        promptServers: () => [],
        lookup: (name) => (name === tool.name ? tool : undefined),
        shownInFull: () => {
          shownCalls++;
          return [tool];
        },
        rewrite: (args) => {
          const rec = args as { tool?: string; arguments?: { repo?: string; limit?: string | number } };
          if (rec.tool !== tool.name || !rec.arguments?.repo) return { ok: false, message: "bad args" };
          return {
            ok: true,
            tool: tool.name,
            args: { repo: rec.arguments.repo, limit: Number(rec.arguments.limit) },
          };
        },
        search: async () => "ok",
        toolState: () => ({
          server: "github",
          state: {
            definition: { name: "list_issues", description: tool.description, inputSchema: {} },
            defHash: "h1",
            status: "on",
            textChecked: true,
          },
        }),
        accept: () => true,
        itemNeedingApproval: () => undefined,
        items: () => [],
        stopSession: async () => {},
        close: async () => {},
      };
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "d1", name: tool.name, args: { repo: "a/b", limit: "7" } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "shown-direct",
        tier: "auto",
        prompt: "list issues",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });

      const outcome = await runGraph(db, "r-shown", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });

      expect(shownCalls).toBe(1);
      expect(registry.version).toBe(origVersion);
      expect(provider.requests[0]!.toolNames).toContain(tool.name);
      expect(calls).toEqual([{ repo: "a/b", limit: 7 }]);
      const events = readRun(db, "r-shown");
      const proposed = events.find((e) => e.kind === "tool.proposed");
      expect(JSON.parse(proposed!.payload)).toMatchObject({ tool: tool.name, args: { repo: "a/b", limit: 7 } });
      expect(outcome.status).toBe("done_unverified");
    } finally {
      db.close();
    }
  });
});
