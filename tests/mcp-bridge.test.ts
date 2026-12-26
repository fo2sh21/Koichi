import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens } from "../src/context/measure.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import type { McpConfig, McpListing } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { createToolCatalog } from "../src/tools/catalog.ts";
import { MCP_BRIDGE_TOOLS, mcpCallTool, mcpSearchTool } from "../src/tools/mcp-bridge.ts";
import { defaultRegistry, getTool, wireSchema } from "../src/tools/registry.ts";

const person: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
let baseDir: string;
let project: string;
let stateDir: string;
let approvals: OutsideApprovals;
let launcher: OutsideLauncher;

beforeAll(() => {
  baseDir = realpathSync(mkdtempSync(join(tmpdir(), "mcp-bridge-")));
});

beforeEach(() => {
  const dir = mkdtempSync(join(baseDir, "t-"));
  project = join(dir, "project");
  stateDir = join(dir, "state");
  mkdirSync(project);
  mkdirSync(stateDir);
  approvals = new OutsideApprovals(stateDir);
  launcher = new OutsideLauncher({ stateDir, approvals });
});

afterAll(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

function setup(showInFull: string[] = []) {
  const item = outsideItem(
    "mcp-server",
    "docs",
    { command: process.execPath, args: ["-e", "process.exit(1)"] },
    { layer: "user", definedIn: "~/.koichi/config.json" },
  );
  const seen = inspectItem(item, { projectRoot: project });
  approvals.approve(item, seen, person);
  const store = openDefinitionStore(stateDir);
  const listing: McpListing = {
    protocol: "2026-07-28",
    tools: [
      {
        name: "search_pages",
        description: "Search documentation pages.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "integer" },
          },
          required: ["query"],
          additionalProperties: false,
        },
      },
      {
        name: "get_page",
        description: "Read a page by id.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
      },
    ],
    resources: [],
  };
  store.remember("docs", seen.hash, listing);
  const config: McpConfig = { servers: [{ item, purpose: "documentation" }], showInFull, errors: [] };
  const mcp = createMcpSet({
    config,
    stateDir,
    projectRoot: project,
    approvals,
    launcher,
    store,
    allowed: openAllowedTools(stateDir),
  });
  return { mcp, store, itemHash: seen.hash };
}

describe("MCP bridge tools", () => {
  test("bridge tools stay under 200 tokens together and are read-tier with tainted output", () => {
    const combined = MCP_BRIDGE_TOOLS.map((t) =>
      JSON.stringify({ name: t.name, description: t.description, schema: wireSchema(t) }),
    ).join("\n");
    expect(estimateTokens(combined)).toBeLessThan(200);
    for (const tool of MCP_BRIDGE_TOOLS) {
      expect(tool.tier).toBe("read");
      expect(tool.effectClass).toBe("read");
      expect(tool.taintsOutput).toBe(true);
    }
  });

  test("rewrite corrects obvious arguments and refuses invalid, unknown, bridge, and built-in tools", () => {
    const { mcp } = setup();
    expect(mcp.rewrite({ tool: "docs__search_pages", arguments: { query: "hooks", limit: "5" } })).toEqual({
      ok: true,
      tool: "docs__search_pages",
      args: { query: "hooks", limit: 5 },
    });

    const badArgs = mcp.rewrite({ tool: "docs__search_pages", arguments: { limit: "nope" } });
    expect(badArgs.ok).toBe(false);
    if (!badArgs.ok) expect(badArgs.message).toContain("Input schema:");

    const unknown = mcp.rewrite({ tool: "docs__search_page", arguments: { query: "x" } });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.message).toContain("docs__search_pages");
      expect(unknown.message).toContain("mcp_search");
    }

    for (const forbidden of ["mcp_search", "mcp_call", "read_file", "READ_FILE", "run_cmd"]) {
      const res = mcp.rewrite({ tool: forbidden, arguments: {} });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.message).toContain("built-in");
    }
  });

  test("mcp_call.run never reaches a server and returns the same preparation message", async () => {
    const { mcp } = setup();
    const resUnknown = await mcpCallTool.run(
      { tool: "docs__missing", arguments: {} },
      { projectRoot: project, mcp, mcpCall: { sessionId: "s1", projectRoot: project, mayStart: true, acceptClean: false } },
    );
    expect(resUnknown).toContain("mcp_search");

    const resValid = await mcpCallTool.run(
      { tool: "docs__search_pages", arguments: { query: "ok", limit: 1 } },
      { projectRoot: project, mcp, mcpCall: { sessionId: "s1", projectRoot: project, mayStart: true, acceptClean: false } },
    );
    expect(String(resValid)).toContain("not prepared");

    const resSearch = await mcpSearchTool.run(
      { query: "pages" },
      { projectRoot: project, mcp, mcpCall: { sessionId: "s1", projectRoot: project, mayStart: false, acceptClean: false } },
    );
    expect(String(resSearch)).toContain("docs__search_pages");
  });

  test("withMcp leaves base untouched when absent or empty, keeps version fixed across server tool changes, and preserves hidden", () => {
    const catalog = createToolCatalog(defaultRegistry());
    expect(catalog.withMcp(catalog.base, undefined)).toBe(catalog.base);
    const emptyMcp = createMcpSet({
      config: { servers: [], showInFull: [], errors: [] },
      stateDir,
      projectRoot: project,
      approvals,
      launcher,
      store: openDefinitionStore(stateDir),
      allowed: openAllowedTools(stateDir),
    });
    expect(catalog.withMcp(catalog.base, emptyMcp)).toBe(catalog.base);
    expect(catalog.knownTools.has("mcp_search")).toBe(true);
    expect(catalog.knownTools.has("mcp_call")).toBe(true);

    const a = setup([]);
    const regNoShown = catalog.withMcp(catalog.base, a.mcp);
    expect(regNoShown.tools.has("mcp_search")).toBe(true);
    expect(regNoShown.tools.has("mcp_call")).toBe(true);
    expect(regNoShown.tools.has("docs__get_page")).toBe(false);
    expect(getTool(regNoShown, "docs__get_page")?.mcp?.server).toBe("docs");

    const b = setup(["docs__get_page"]);
    const regWithShown = catalog.withMcp(catalog.base, b.mcp);
    expect(regWithShown.tools.has("docs__get_page")).toBe(true);
    expect(regWithShown.version).toBe(regNoShown.version);
    expect(regWithShown.version).not.toBe(catalog.base.version);

    const withSkillAndGuide = catalog.withGuide(catalog.withSkill(regNoShown, true), true);
    expect(getTool(withSkillAndGuide, "docs__get_page")?.mcp?.tool).toBe("get_page");
  });
});
