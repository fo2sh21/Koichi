import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, readRun } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { rewriteMcpProposal } from "../src/graph/engine/mcp-rewrite.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpRewrite, type McpSet } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry, type ToolRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lma-mcp-rewrite-"));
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

function makeBridgeTools(onCallRun?: () => void): { search: ToolDef; call: ToolDef } {
  const search: ToolDef = {
    name: MCP_SEARCH_TOOL,
    description: "Search MCP tools.",
    inputSchema: z.strictObject({ query: z.string().optional(), server: z.string().optional() }),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    taintsOutput: true,
    validate: () => null,
    run: async () => "search results",
  };
  const call: ToolDef = {
    name: MCP_CALL_TOOL,
    description: "Call MCP tool.",
    inputSchema: z.strictObject({ tool: z.string(), arguments: z.record(z.string(), z.unknown()) }),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    validate: () => null,
    run: async () => {
      onCallRun?.();
      return "bridge error: search first";
    },
  };
  return { search, call };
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

function makeRegistryWithHidden(bridge: { search: ToolDef; call: ToolDef }, realTools: ToolDef[]): ToolRegistry {
  const base = createRegistry([...defaultRegistry().tools.values(), bridge.search, bridge.call]);
  const hiddenMap = new Map(realTools.map((t) => [t.name, t]));
  return Object.freeze({
    ...base,
    hidden: (name: string) => hiddenMap.get(name),
  });
}

function makeFakeMcp(opts: {
  tools: Map<string, ToolDef>;
  rewrite: (args: unknown) => McpRewrite;
}): McpSet {
  return {
    promptServers: () => [{ name: "github", purpose: "issues" }],
    lookup: (name) => opts.tools.get(name),
    shownInFull: () => [],
    rewrite: opts.rewrite,
    search: async () => "ok",
    toolState: (name) => {
      const t = opts.tools.get(name);
      if (!t?.mcp) return undefined;
      return {
        server: t.mcp.server,
        state: {
          definition: { name: t.mcp.tool, description: t.description, inputSchema: {} },
          defHash: t.mcp.defHash,
          status: "on",
          textChecked: true,
        },
      };
    },
    accept: () => true,
    itemNeedingApproval: () => undefined,
    items: () => [],
    stopSession: async () => {},
    close: async () => {},
  };
}

function payloadOf(events: ReturnType<typeof readRun>, kind: string): Record<string, unknown>[] {
  return events.filter((e) => e.kind === kind).map((e) => JSON.parse(e.payload) as Record<string, unknown>);
}

describe("mcp_call proposal rewrite", () => {
  test("rewrites mcp_call to real tool and corrected args while transcript keeps model call", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const serverCalls: unknown[] = [];
      const bridgeCalls: number[] = [];
      const hookCalls: string[] = [];
      const real = makeMcpTool("github__list_issues", "hash-1", (args) => {
        serverCalls.push(args);
        return { issues: [1, 2] };
      });
      const bridge = makeBridgeTools(() => bridgeCalls.push(1));
      const registry = makeRegistryWithHidden(bridge, [real]);
      const mcp = makeFakeMcp({
        tools: new Map([[real.name, real]]),
        rewrite: (args) => {
          const rec = args as { tool?: string; arguments?: { repo?: string; limit?: string } };
          if (rec.tool === real.name) {
            return { ok: true, tool: real.name, args: { repo: rec.arguments?.repo, limit: Number(rec.arguments?.limit) } };
          }
          return { ok: false, message: "unknown tool" };
        },
      });
      const provider = createStubProvider([
        stubTurn({
          calls: [{ id: "tc-1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { repo: "a/b", limit: "5" } } }],
        }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "rw-ok",
        prompt: "list issues",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });

      const paused = await runGraph(db, "r1", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        beforeToolResultCommit: (info) => {
          hookCalls.push(info.tool);
        },
      });
      expect(paused.status).toBe("paused");
      expect(paused.pauseReason).toBe("awaiting-ask");

      const pausePayload = payloadOf(paused.events, "run.paused")[0]!;
      expect(pausePayload.tool).toBe(real.name);
      expect(payloadOf(paused.events, "tool.proposed")[0]!.tool).toBe(real.name);
      expect(payloadOf(paused.events, "tool.proposed")[0]!.args).toEqual({ repo: "a/b", limit: 5 });

      const assistantRow = projectedTranscript(db, "r1").find((r) => r.item_kind === "assistant");
      expect(assistantRow).toBeDefined();
      const assistant = loadTranscriptItem(db, assistantRow!.blob_ref);
      expect(assistant.kind).toBe("assistant");
      if (assistant.kind === "assistant") {
        expect(assistant.toolCalls[0]!.name).toBe(MCP_CALL_TOOL);
        expect(assistant.toolCalls[0]!.id).toBe("tc-1");
        expect(assistant.toolCalls[0]!.args).toEqual({ tool: real.name, arguments: { repo: "a/b", limit: "5" } });
      }

      const done = await resumeGraph(db, "r1", {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        humanApprovalId: "appr-1",
        grantScope: "run",
        beforeToolResultCommit: (info) => {
          hookCalls.push(info.tool);
        },
      });
      expect(done.status).toBe("succeeded");
      expect(serverCalls).toEqual([{ repo: "a/b", limit: 5 }]);
      expect(bridgeCalls).toHaveLength(0);
      expect(hookCalls).toEqual([real.name]);
      expect(payloadOf(done.events, "tool.approved")[0]!.tool).toBe(real.name);
      expect(payloadOf(done.events, "tool.result")[0]!.tool).toBe(real.name);
      expect(payloadOf(done.events, "grant.recorded")[0]!.tool).toBe(real.name);
      expect(payloadOf(done.events, "grant.recorded")[0]!.grantKey).toBe(`${real.name}#hash-1`);
    } finally {
      db.close();
    }
  });

  test("failed rewrite stays mcp_call and never reaches server", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let serverHits = 0;
      let bridgeHits = 0;
      const real = makeMcpTool("github__list_issues", "hash-1", () => {
        serverHits++;
        return "nope";
      });
      const bridge = makeBridgeTools(() => {
        bridgeHits++;
      });
      const registry = makeRegistryWithHidden(bridge, [real]);
      const mcp = makeFakeMcp({
        tools: new Map([[real.name, real]]),
        rewrite: () => ({ ok: false, message: "unknown tool: nope" }),
      });
      const provider = createStubProvider([
        stubTurn({
          calls: [{ id: "tc-bad", name: MCP_CALL_TOOL, args: { tool: "nope", arguments: {} } }],
        }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "rw-bad",
        prompt: "try bad",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });

      const done = await runGraph(db, "r-bad", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(done.status).toBe("succeeded");
      expect(serverHits).toBe(0);
      expect(bridgeHits).toBe(1);
      expect(payloadOf(done.events, "tool.proposed")[0]!.tool).toBe(MCP_CALL_TOOL);
    } finally {
      db.close();
    }
  });

  test("rewrite targeting built-in or bridge tool is refused", () => {
    const bridge = makeBridgeTools();
    const registry = makeRegistryWithHidden(bridge, []);
    const mcp = makeFakeMcp({
      tools: new Map(),
      rewrite: (args) => {
        const name = (args as { tool: string }).tool;
        return { ok: true, tool: name, args: {} };
      },
    });
    for (const target of ["read_file", MCP_CALL_TOOL, MCP_SEARCH_TOOL]) {
      const p = { tool: MCP_CALL_TOOL, args: { tool: target, arguments: {} }, toolCallId: "tc-x" };
      expect(rewriteMcpProposal(p, mcp, registry)).toBe(p);
    }
  });

  test("mcp_call naming a tool shown in full runs that tool", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const serverCalls: unknown[] = [];
      let bridgeHits = 0;
      const real = makeMcpTool("github__list_issues", "hash-1", (args) => {
        serverCalls.push(args);
        return { issues: [] };
      });
      const bridge = makeBridgeTools(() => {
        bridgeHits++;
      });
      const base = createRegistry([...defaultRegistry().tools.values(), bridge.search, bridge.call, real]);
      const registry = Object.freeze({ ...base, hidden: (name: string) => (name === real.name ? real : undefined) });
      const mcp = makeFakeMcp({
        tools: new Map([[real.name, real]]),
        rewrite: (args) => {
          const rec = args as { tool?: string; arguments?: { repo?: string; limit?: string } };
          if (rec.tool === real.name) {
            return { ok: true, tool: real.name, args: { repo: rec.arguments?.repo, limit: Number(rec.arguments?.limit) } };
          }
          return { ok: false, message: "unknown tool" };
        },
      });
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "tc-shown", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { repo: "a/b", limit: "7" } } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "rw-shown",
        prompt: "list issues",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const paused = await runGraph(db, "r-shown", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(paused.status).toBe("paused");
      expect(payloadOf(paused.events, "tool.proposed")[0]!.tool).toBe(real.name);
      expect(payloadOf(paused.events, "tool.proposed")[0]!.args).toEqual({ repo: "a/b", limit: 7 });
      const done = await resumeGraph(db, "r-shown", {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        humanApprovalId: "appr-shown",
        grantScope: "run",
      });
      expect(done.status).toBe("succeeded");
      expect(bridgeHits).toBe(0);
      expect(serverCalls).toEqual([{ repo: "a/b", limit: 7 }]);
    } finally {
      db.close();
    }
  });

  test("denial memory and repeat detection see real tool name", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const real = makeMcpTool("github__list_issues", "hash-1", () => ({ ok: true }));
      const bridge = makeBridgeTools();
      const registry = makeRegistryWithHidden(bridge, [real]);
      const mcp = makeFakeMcp({
        tools: new Map([[real.name, real]]),
        rewrite: (args) => {
          const rec = args as { tool: string; arguments: Record<string, unknown> };
          return { ok: true, tool: rec.tool, args: rec.arguments };
        },
      });
      const denyProvider = createStubProvider([
        stubTurn({
          calls: [{ id: "tc-d1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { repo: "a/b" } } }],
        }),
        stubTurn({
          calls: [{ id: "tc-d2", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { repo: "a/b" } } }],
        }),
        stubTurn({ text: "ok", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "rw-deny",
        prompt: "list issues",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const paused = await runGraph(db, "r-deny", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: denyProvider,
        registry,
        mcp,
      });
      expect(paused.status).toBe("paused");
      const afterDeny = await resumeGraph(db, "r-deny", {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: denyProvider,
        registry,
        mcp,
        denyAsk: true,
        denyReason: "no",
        denyHuman: true,
      });
      expect(afterDeny.status).toBe("succeeded");
      expect(payloadOf(afterDeny.events, "grant.denied")[0]!.tool).toBe(real.name);
      expect(payloadOf(afterDeny.events, "tool.denied").some((d) => d.tool === real.name)).toBe(true);

      const repeatProvider = createStubProvider([
        stubTurn({ calls: [{ id: "r1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { repo: "x/y" } } }] }),
        stubTurn({ calls: [{ id: "r2", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { repo: "x/y" } } }] }),
        stubTurn({ calls: [{ id: "r3", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { repo: "x/y" } } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const repeatManifest = buildReActGraph({
        id: "rw-rep",
        tier: "auto",
        prompt: "repeat",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const repDone = await runGraph(db, "r-rep", repeatManifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider: repeatProvider,
        registry,
        mcp,
        repeatedCallWarn: 3,
      });
      const warn = payloadOf(repDone.events, "loop.warn").find((w) => w.reason === "repeated_call_warning");
      expect(warn).toBeDefined();
      expect(warn!.tool).toBe(real.name);
    } finally {
      db.close();
    }
  });
});
