import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet } from "../src/mcp/types.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lma-mcp-out-"));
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

function makeBridgeRegistry(onSearch?: () => void) {
  const search: ToolDef = {
    name: MCP_SEARCH_TOOL,
    description: "Search MCP.",
    inputSchema: z.strictObject({ query: z.string().optional(), server: z.string().optional() }),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    validate: () => null,
    run: async () => {
      onSearch?.();
      return "results";
    },
  };
  const call: ToolDef = {
    name: MCP_CALL_TOOL,
    description: "Call MCP.",
    inputSchema: z.strictObject({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) }),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    validate: () => null,
    run: async () => "never",
  };
  return createRegistry([...defaultRegistry().tools.values(), search, call]);
}

function makeServerItem(root: string) {
  writeFileSync(join(root, "server.js"), "console.log('hi');\n", "utf8");
  return outsideItem(
    "mcp-server",
    "demo",
    { command: "node", args: ["./server.js"] },
    { layer: "project", definedIn: join(root, ".koichi", "config.json"), projectRoot: root },
  );
}

function makeFakeMcp(stateDir: string, root: string, item: ReturnType<typeof makeServerItem>): McpSet {
  const approvals = new OutsideApprovals(stateDir);
  const isApproved = () => approvals.isApproved(item.kind, item.name, inspectItem(item, { projectRoot: root }).hash);
  return {
    promptServers: () => [],
    lookup: () => undefined,
    shownInFull: () => [],
    rewrite: (args) => {
      const rec = args as { tool?: string; arguments?: Record<string, unknown> };
      if (rec.tool === "demo__ping") return { ok: true, tool: "demo__ping", args: rec.arguments ?? {} };
      return { ok: false, message: "unknown" };
    },
    search: async () => "ok",
    toolState: () => undefined,
    accept: () => true,
    itemNeedingApproval: (tool, args) => {
      if (isApproved()) return undefined;
      if (tool === MCP_SEARCH_TOOL && (args as { server?: string } | null)?.server === "demo") return item;
      if (tool === "demo__ping") return item;
      return undefined;
    },
    items: () => [item],
    stopSession: async () => {},
    close: async () => {},
  };
}

describe("MCP server outside-open ask card", () => {
  test("asks with server card for mcp_search {server} and unapproved real tool", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let searchRan = 0;
      const registry = makeBridgeRegistry(() => searchRan++);
      const item = makeServerItem(root);
      const mcp = makeFakeMcp(stateDir, root, item);

      const p1 = createStubProvider([
        stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] }),
      ]);
      const m1 = buildReActGraph({
        id: "out-search",
        prompt: "search demo",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const r1 = await runGraph(db, "r-s1", m1, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider: p1,
        registry,
        mcp,
      });
      expect(r1.status).toBe("paused");
      expect(searchRan).toBe(0);
      const paused1 = JSON.parse(r1.events.find((e) => e.kind === "run.paused")!.payload) as Record<string, unknown>;
      expect((paused1.outsideItem as { kind: string; name: string }).kind).toBe("mcp-server");
      expect((paused1.outsideItem as { kind: string; name: string }).name).toBe("demo");
      expect(Array.isArray(paused1.card)).toBe(true);

      const p2 = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__ping", arguments: {} } }] }),
      ]);
      const r2 = await runGraph(db, "r-c1", m1, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider: p2,
        registry,
        mcp,
      });
      expect(r2.status).toBe("paused");
      const paused2 = JSON.parse(r2.events.find((e) => e.kind === "run.paused")!.payload) as Record<string, unknown>;
      expect(paused2.tool).toBe("demo__ping");
      expect((paused2.outsideItem as { kind: string; name: string }).kind).toBe("mcp-server");
    } finally {
      db.close();
    }
  });

  test("plan mode refuses unapproved server without starting it", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let searchRan = 0;
      const registry = makeBridgeRegistry(() => searchRan++);
      const item = makeServerItem(root);
      const mcp = makeFakeMcp(stateDir, root, item);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "out-plan",
        prompt: "search demo",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "read" },
      });
      const out = await runGraph(db, "r-plan", manifest, {
        mode: "plan",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(searchRan).toBe(0);
      const denied = out.events.find((e) => e.kind === "tool.denied");
      expect(denied).toBeDefined();
      expect(JSON.parse(denied!.payload).reason).toContain("plan mode");
    } finally {
      db.close();
    }
  });

  test("auto tier warns once and refuses unapproved server", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let searchRan = 0;
      const registry = makeBridgeRegistry(() => searchRan++);
      const item = makeServerItem(root);
      const mcp = makeFakeMcp(stateDir, root, item);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "s1", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] }),
        stubTurn({ calls: [{ id: "s2", name: MCP_SEARCH_TOOL, args: { server: "demo" } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "out-auto",
        tier: "auto",
        prompt: "search demo",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-auto", manifest, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(searchRan).toBe(0);
      const warns = out.events.filter(
        (e) => e.kind === "loop.warn" && JSON.parse(e.payload).kind === "outside_item_needs_approval",
      );
      expect(warns).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
