import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, startRun } from "../src/core/event-log.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { verifyStaticMaxSurface } from "../src/graph/gate.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { checkProposal } from "../src/graph/engine/batch-plan.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { runGraph } from "../src/graph/executor.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { requestToolTool } from "../src/tools/request_tool.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lma-mcp-gate-"));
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

function makeMcpTool(name: string, defHash: string, onRun: () => unknown): ToolDef {
  const [server, tool] = name.split("__");
  return {
    name,
    mcp: { server: server!, tool: tool!, defHash },
    description: "List issues.",
    inputSchema: z.strictObject({}),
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
    run: async () => onRun(),
  };
}

describe("lane D review follow-ups", () => {
  test("mcpAllowed is passed through checkProposal and dispatch", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let ran = 0;
      const real = makeMcpTool("github__list_issues", "h1", () => {
        ran++;
        return "ok";
      });
      const search: ToolDef = {
        name: MCP_SEARCH_TOOL,
        description: "Search MCP.",
        inputSchema: z.strictObject({}),
        schemaVersion: 1,
        tier: "read",
        effectClass: "read",
        validate: () => null,
        run: async () => "ok",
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
      const registry = createRegistry([...defaultRegistry().tools.values(), search, call]);
      const allowedHashes = new Set<string>(["github__list_issues#h1"]);
      const mcp = {
        promptServers: () => [],
        lookup: (name: string) => (name === real.name ? real : undefined),
        shownInFull: () => [],
        rewrite: (args: unknown) => {
          const rec = args as { tool?: string; arguments?: Record<string, unknown> };
          return { ok: true as const, tool: rec.tool!, args: rec.arguments ?? {} };
        },
        search: async () => "ok",
        toolState: () => ({
          server: "github",
          state: {
            definition: { name: "list_issues", description: real.description, inputSchema: {} },
            defHash: "h1",
            status: "on" as const,
            textChecked: true,
          },
        }),
        accept: () => true,
        itemNeedingApproval: () => undefined,
        items: () => [],
        stopSession: async () => {},
        close: async () => {},
        mcpAllowed: (tool: string, defHash: string) => allowedHashes.has(`${tool}#${defHash}`),
      } satisfies McpSet & { mcpAllowed: (tool: string, defHash: string) => boolean };

      const manifest = buildReActGraph({
        id: "mcp-allow-bp",
        prompt: "list",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const desugared = desugarManifest(manifest, { projectRoot: root, registry });
      startRun(db, "r-bp", { tier: "direct" });
      const rc = new RunContext(
        db,
        desugared,
        {
          v: 2,
          runId: "r-bp",
          manifest,
          registrySnapshot: desugared.registrySnapshot,
          planEnvelope: desugared.planEnvelope,
          cursor: {
            currentNodeId: null,
            frames: [],
            stateEntries: [],
            observations: [],
            trackedPaths: [],
            consecutiveFailures: 0,
            callHistory: [],
            repairCounts: [],
            pendingProposal: null,
          },
        },
        { mode: "build", attended: true, projectRoot: root, stateDir, registry, mcp },
        {},
        new Set(),
        Date.now(),
      );
      expect(checkProposal(rc, real.name, {}).verdict).toBe("allow");
      allowedHashes.clear();
      expect(checkProposal(rc, real.name, {}).verdict).toBe("ask");
      allowedHashes.add("github__list_issues#h1");

      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: {} } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      await runGraph(db, "r-disp-allow", manifest, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(ran).toBe(1);
    } finally {
      db.close();
    }
  });

  test("verifyStaticMaxSurface uses allowedToolsIncludes without letting mcp_call authorize non-MCP tools", () => {
    const root = mkdtempSync(join(tmpdir(), "lma-mcp-gate-surf-"));
    dirs.push(root);
    const real = makeMcpTool("github__list_issues", "h1", () => "ok");
    const registry = Object.freeze({
      ...defaultRegistry(),
      hidden: (name: string) => (name === real.name ? real : undefined),
    });
    const emitted = desugarManifest(
      {
        id: "sub-mcp",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "a1",
        nodes: [{ id: "a1", kind: "act", tool: real.name, args: {}, declaredEffectClass: "opaque" }],
        edges: [],
        planEnvelope: { allowedTools: [real.name], maxEffectClass: "opaque" },
      },
      { projectRoot: root, registry },
    );
    const surface = {
      maxNodes: 5,
      maxEdges: 5,
      maxDepth: 5,
      maxEffectClass: "opaque" as const,
      allowedTools: [MCP_CALL_TOOL],
    };
    expect(verifyStaticMaxSurface(surface, emitted, (n) => n === real.name).ok).toBe(true);
    expect(verifyStaticMaxSurface(surface, emitted).ok).toBe(false);

    const emittedRunCmd = desugarManifest(
      {
        id: "sub-cmd",
        version: "1.0.0",
        tier: "direct",
        entryNodeId: "a1",
        nodes: [{ id: "a1", kind: "act", tool: "run_cmd", args: { command: "echo 1" }, declaredEffectClass: "process_spawn" }],
        edges: [],
        planEnvelope: { allowedTools: ["run_cmd"], maxEffectClass: "process_spawn" },
      },
      { projectRoot: root, registry },
    );
    expect(verifyStaticMaxSurface(surface, emittedRunCmd, (n) => n === real.name).ok).toBe(false);
  });

  test("request_tool uses allowedToolsIncludes", async () => {
    const real = makeMcpTool("github__list_issues", "h1", () => "ok");
    const mcp: McpSet = {
      promptServers: () => [],
      lookup: (name) => (name === real.name ? real : undefined),
      shownInFull: () => [],
      rewrite: () => ({ ok: false, message: "no" }),
      search: async () => "ok",
      toolState: () => undefined,
      accept: () => true,
      itemNeedingApproval: () => undefined,
      items: () => [],
      stopSession: async () => {},
      close: async () => {},
    };
    const allowedViaBridge = (await requestToolTool.run(
      { capability: real.name, reason: "need it" },
      { projectRoot: "/p", knownTools: [real.name], allowedTools: [MCP_CALL_TOOL], mcp },
    )) as { exists?: boolean };
    expect(allowedViaBridge.exists).toBeUndefined();

    const blockedBuiltIn = (await requestToolTool.run(
      { capability: "run_cmd", reason: "need it" },
      { projectRoot: "/p", knownTools: ["run_cmd"], allowedTools: [MCP_CALL_TOOL], mcp },
    )) as { exists?: boolean };
    expect(blockedBuiltIn.exists).toBe(true);
  });
});
