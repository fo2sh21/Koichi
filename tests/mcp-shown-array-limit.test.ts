import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMcpServers } from "../src/config/mcp.ts";
import { estimateTokens } from "../src/context/measure.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { MAX_SHOWN_IN_FULL_TOKENS, toolTokens } from "../src/mcp/service.ts";
import type { McpListing } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { createSessionMcp, loadMcpConfigForProject, openMcpSetForProject } from "../src/runtime/mcp-home.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { wireSchema } from "../src/tools/registry.ts";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function wireArrayTokens(defs: readonly ToolDef[]): number {
  const wire = defs.map((d) => ({
    type: "function",
    function: { name: d.name, description: d.description, parameters: wireSchema(d) },
  }));
  return estimateTokens(JSON.stringify(wire));
}

function setup(toolCount: number) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-shown-array-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  const serverProg = join(base, "dummy-server.mjs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  writeFileSync(serverProg, "// never started\n");
  const sample = { name: "s__t000", description: "d", inputSchema: { type: "object" } };
  const sampleBytes = Buffer.byteLength(
    JSON.stringify({ type: "function", function: { name: sample.name, description: sample.description, parameters: sample.inputSchema } }),
    "utf8",
  );
  const padding = (3 - (sampleBytes % 3)) % 3;
  const description = `d${"x".repeat(padding)}`;
  const tools: McpListing["tools"] = [];
  const showInFull: string[] = [];
  for (let i = 0; i < toolCount; i++) {
    const name = `t${String(i).padStart(3, "0")}`;
    tools.push({ name, description, inputSchema: { type: "object" } });
    showInFull.push(`s__${name}`);
  }
  writeFileSync(
    userConfig,
    JSON.stringify({ mcp: { servers: { s: { command: serverProg, args: [] } }, showInFull } }),
  );
  const cfg = loadMcpServers({ userPath: userConfig, projectRoot, warnings: [] });
  const entry = cfg.servers.find((s) => s.item.name === "s")!;
  const seen = inspectItem(entry.item, { projectRoot });
  new OutsideApprovals(stateDir).approve(entry.item, seen, {
    clientId: "tester",
    name: "Tester",
    kind: "human",
    scopes: ["admin"],
  });
  openDefinitionStore(stateDir).remember("s", seen.hash, { protocol: "legacy", tools, resources: [] });
  return { stateDir, projectRoot, userConfig, description };
}

describe("shown-in-full tools fit the token limit as a serialized tools array", () => {
  test("counts brackets and commas so the whole array stays within 10,000 tokens", () => {
    const env = setup(400);
    const oneBytes = Buffer.byteLength(
      JSON.stringify({ type: "function", function: { name: "s__t000", description: env.description, parameters: { type: "object" } } }),
      "utf8",
    );
    expect(oneBytes % 3).toBe(0);
    const exactFitCount = Math.floor((MAX_SHOWN_IN_FULL_TOKENS * 3) / oneBytes);

    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userConfig })!;
    try {
      const shown = mcp.shownInFull();
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.length).toBeLessThan(exactFitCount);
      expect(wireArrayTokens(shown)).toBeLessThanOrEqual(MAX_SHOWN_IN_FULL_TOKENS);
      expect(shown.reduce((n, d) => n + toolTokens(d), 0)).toBeLessThanOrEqual(MAX_SHOWN_IN_FULL_TOKENS);
      const warnings = mcp.warnings();
      expect(warnings).toHaveLength(400 - shown.length);
      expect(warnings[0]).toContain(`s__t${String(shown.length).padStart(3, "0")}: over the 10,000-token limit`);
    } finally {
      void mcp.close();
    }
  });

  test("the session path used by the daemon applies the same array limit", () => {
    const env = setup(400);
    const config = loadMcpConfigForProject(env.stateDir, env.projectRoot, { userPath: env.userConfig });
    const session = createSessionMcp({ stateDir: env.stateDir, projectRoot: env.projectRoot, config });
    try {
      const shown = session.shownInFull();
      expect(shown.length).toBeGreaterThan(0);
      expect(shown.length).toBeLessThan(400);
      expect(wireArrayTokens(shown)).toBeLessThanOrEqual(MAX_SHOWN_IN_FULL_TOKENS);
      expect(session.warnings()).toHaveLength(400 - shown.length);
    } finally {
      void session.close();
    }
  });

  test("small shown-in-full lists are still shown completely with no warnings", () => {
    const env = setup(3);
    const mcp = openMcpSetForProject({ stateDir: env.stateDir, projectRoot: env.projectRoot, userPath: env.userConfig })!;
    try {
      const shown = mcp.shownInFull();
      expect(shown.map((d) => d.name)).toEqual(["s__t000", "s__t001", "s__t002"]);
      expect(mcp.warnings()).toEqual([]);
      expect(wireArrayTokens(shown)).toBeLessThanOrEqual(MAX_SHOWN_IN_FULL_TOKENS);
    } finally {
      void mcp.close();
    }
  });
});
