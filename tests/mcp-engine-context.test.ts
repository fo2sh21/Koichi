import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog, startRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { makeMcpCheckFn, type McpCheckRunner } from "../src/graph/engine/mcp-check.ts";
import { buildMcpToolContext } from "../src/graph/engine/mcp-registry.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpCallContext, type McpSet } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolContext, ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lma-mcp-ctx-"));
  dirs.push(dir);
  const root = join(dir, "proj");
  const stateDir = join(dir, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "hello");
  const db = openLog(join(dir, "runs.db"));
  return { root, stateDir, db };
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeMcpTool(onCtx: (ctx: ToolContext) => void): ToolDef {
  return {
    name: "github__list_issues",
    mcp: { server: "github", tool: "list_issues", defHash: "h1" },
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
      grantKey: "github__list_issues#h1",
      outsideWrite: false,
      runsProjectCode: false,
    }),
    validate: () => null,
    run: async (_args, ctx) => {
      onCtx(ctx);
      return "ok";
    },
  };
}

function makeFakeMcp(real: ToolDef): McpSet {
  return {
    promptServers: () => [],
    lookup: (name) => (name === real.name ? real : undefined),
    shownInFull: () => [],
    rewrite: () => ({ ok: false, message: "no" }),
    search: async () => "ok",
    toolState: () => ({
      server: "github",
      state: {
        definition: { name: "list_issues", description: real.description, inputSchema: {} },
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
}

function makeRc(db: ReturnType<typeof openLog>, root: string, stateDir: string, extra: Record<string, unknown>, tier: "direct" | "auto" = "direct") {
  const real = makeMcpTool(() => {});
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
    inputSchema: z.strictObject({}),
    schemaVersion: 1,
    tier: "read",
    effectClass: "read",
    validate: () => null,
    run: async () => "ok",
  };
  const registry = createRegistry([...defaultRegistry().tools.values(), search, call]);
  const mcp = makeFakeMcp(real);
  const manifest = buildReActGraph({ id: "ctx-test", tier, prompt: "hi" });
  const desugared = desugarManifest(manifest, { projectRoot: root, registry });
  const runId = `r-${Math.random().toString(36).slice(2, 8)}`;
  startRun(db, runId, { tier });
  const rc = new RunContext(
    db,
    desugared,
    {
      v: 2,
      runId,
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
    { mode: "build", projectRoot: root, stateDir, registry, mcp, ...extra },
    {},
    new Set(),
    Date.now(),
  );
  return { rc, registry, real, search, call, mcp };
}

describe("MCP ToolContext and check helper", () => {
  test("only bridge and real server tools get mcp and mcpCall during dispatch", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const seenSearch: (McpCallContext | undefined)[] = [];
      const seenReal: (McpCallContext | undefined)[] = [];
      const seenRead: (McpCallContext | undefined)[] = [];
      const real = makeMcpTool((ctx) => seenReal.push(ctx.mcpCall));
      const search: ToolDef = {
        name: MCP_SEARCH_TOOL,
        description: "Search MCP.",
        inputSchema: z.strictObject({ query: z.string().optional() }),
        schemaVersion: 1,
        tier: "read",
        effectClass: "read",
        validate: () => null,
        run: async (_args, ctx) => {
          seenSearch.push(ctx.mcpCall);
          return "found";
        },
      };
      const readOrig = defaultRegistry().tools.get("read_file")!;
      const readSpy: ToolDef = {
        ...readOrig,
        run: async (args, ctx) => {
          seenRead.push(ctx.mcpCall);
          return readOrig.run(args, ctx);
        },
      };
      const registry = createRegistry([
        ...[...defaultRegistry().tools.values()].filter((t) => t.name !== "read_file"),
        readSpy,
        search,
      ]);
      const mcp = makeFakeMcp(real);
      const provider = createStubProvider([
        stubTurn({
          calls: [
            { id: "c1", name: "read_file", args: { path: "a.txt" } },
            { id: "c2", name: MCP_SEARCH_TOOL, args: { query: "issues" } },
            { id: "c3", name: real.name, args: {} },
          ],
        }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "ctx-dispatch",
        tier: "auto",
        prompt: "run",
        planEnvelope: { allowedTools: [...registry.tools.keys(), real.name], maxEffectClass: "opaque" },
      });

      await runGraph(db, "r-ctx", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });

      expect(seenRead).toEqual([undefined]);
      expect(seenSearch).toHaveLength(1);
      expect(seenSearch[0]?.mayStart).toBe(true);
      expect(seenSearch[0]?.acceptClean).toBe(true);
      expect(seenReal).toHaveLength(1);
      expect(seenReal[0]?.mayStart).toBe(true);
      expect(seenReal[0]?.acceptClean).toBe(true);
    } finally {
      db.close();
    }
  });

  test("mayStart, acceptClean, and check flags follow mode, smart, tier, and attended", () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const dummyRunner: McpCheckRunner = async () => new Map();
      const provider = createStubProvider([]);
      const sig = new AbortController().signal;

      const buildUnattended = makeRc(db, root, stateDir, { mode: "build", attended: false, provider });
      const bCtx = buildMcpToolContext(buildUnattended.rc, "n1", buildUnattended.search, sig, dummyRunner)!;
      expect(bCtx.mcpCall.mayStart).toBe(true);
      expect(bCtx.mcpCall.acceptClean).toBe(false);
      expect(bCtx.mcpCall.check).toBeUndefined();

      const buildAttended = makeRc(db, root, stateDir, { mode: "build", attended: true, provider });
      const baCtx = buildMcpToolContext(buildAttended.rc, "n1", buildAttended.real, sig, dummyRunner)!;
      expect(baCtx.mcpCall.mayStart).toBe(true);
      expect(baCtx.mcpCall.acceptClean).toBe(false);
      expect(baCtx.mcpCall.check).toBeUndefined();
      expect(makeMcpCheckFn(buildAttended.rc, "n1", dummyRunner)).toBeUndefined();

      const smartAttended = makeRc(db, root, stateDir, { mode: "build", smart: true, attended: true, provider });
      const saCtx = buildMcpToolContext(smartAttended.rc, "n1", smartAttended.call, sig, dummyRunner)!;
      expect(saCtx.mcpCall.mayStart).toBe(true);
      expect(saCtx.mcpCall.acceptClean).toBe(true);
      expect(saCtx.mcpCall.check).toBeDefined();

      const autoAttended = makeRc(db, root, stateDir, { mode: "build", attended: true, provider }, "auto");
      const aaCtx = buildMcpToolContext(autoAttended.rc, "n1", autoAttended.real, sig, dummyRunner)!;
      expect(aaCtx.mcpCall.acceptClean).toBe(true);
      expect(aaCtx.mcpCall.check).toBeDefined();

      const autoUnattended = makeRc(db, root, stateDir, { mode: "build", attended: false, provider }, "auto");
      const auCtx = buildMcpToolContext(autoUnattended.rc, "n1", autoUnattended.real, sig, dummyRunner)!;
      expect(auCtx.mcpCall.acceptClean).toBe(true);
      expect(auCtx.mcpCall.check).toBeUndefined();

      const planAttended = makeRc(db, root, stateDir, { mode: "plan", attended: true, provider });
      const pCtx = buildMcpToolContext(planAttended.rc, "n1", planAttended.search, sig, dummyRunner)!;
      expect(pCtx.mcpCall.mayStart).toBe(false);
      expect(pCtx.mcpCall.check).toBeUndefined();

      const readTool = buildAttended.registry.tools.get("read_file")!;
      expect(buildMcpToolContext(buildAttended.rc, "n1", readTool, sig, dummyRunner)).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test("makeMcpCheckFn runs through sendBudgetedCall and falls back to unanswered on error", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const provider = createStubProvider([
        stubTurn({ text: "ok-json", finish: "stop" }),
      ]);
      const buildOnly = makeRc(db, root, stateDir, { mode: "build", attended: true, provider, model: "m-test" }).rc;
      expect(makeMcpCheckFn(buildOnly, "n1", async () => new Map())).toBeUndefined();
      const { rc } = makeRc(db, root, stateDir, { mode: "build", smart: true, attended: true, provider, model: "m-test" });
      const runner: McpCheckRunner = async ({ ask, request }) => {
        const res = await ask({ system: "sys", user: "usr", maxOutputTokens: 128 });
        expect(res.text).toBe("ok-json");
        return new Map([[request.tools[0]!.definition.name, { verdict: "clean", why: "fine" }]]);
      };
      const checkFn = makeMcpCheckFn(rc, "n1", runner)!;
      const out = await checkFn({
        server: "github",
        tools: [{ definition: { name: "list_issues", description: "List.", inputSchema: {} }, defHash: "h1", status: "unchecked", textChecked: false }],
      });
      expect(out.get("list_issues")).toEqual({ verdict: "clean", why: "fine" });

      const failCheck = makeMcpCheckFn(rc, "n1", async () => {
        throw new Error("boom");
      })!;
      const failed = await failCheck({
        server: "github",
        tools: [{ definition: { name: "list_issues", description: "List.", inputSchema: {} }, defHash: "h1", status: "unchecked", textChecked: false }],
      });
      expect(failed.get("list_issues")?.verdict).toBe("unanswered");
    } finally {
      db.close();
    }
  });
});
