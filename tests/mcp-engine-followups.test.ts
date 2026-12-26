import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { compilePrefix } from "../src/context/compiler.ts";
import { readDbBlob } from "../src/core/db-blobs.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { drainHeld } from "../src/daemon/sessions/held-run.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { desugarManifest } from "../src/graph/desugar.ts";
import { withEntryRegistry } from "../src/graph/engine/entry-registry.ts";
import { RunContext } from "../src/graph/engine/run-context.ts";
import { maybeSwapToolsets } from "../src/graph/engine/toolset-swap.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { createRegistry, defaultRegistry, getTool } from "../src/tools/registry.ts";
import { activeRegistry } from "../src/tools/toolsets.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import { argHash } from "../src/gateway/grants.ts";
import { callStateDigest } from "../src/gateway/review/state-digest.ts";

const dirs: string[] = [];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lma-mcp-fu-"));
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

function makeMcpTool(name = "github__list_issues", defHash = "h1"): ToolDef {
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
    run: async () => "ok",
  };
}

function makeFakeMcp(tool: ToolDef, servers: { name: string; purpose?: string }[] = [], shown: ToolDef[] = []): McpSet {
  return {
    promptServers: () => servers,
    lookup: (name) => (name === tool.name ? tool : undefined),
    shownInFull: () => shown,
    rewrite: () => ({ ok: false, message: "no" }),
    search: async () => "ok",
    toolState: () => ({
      server: tool.mcp!.server,
      state: {
        definition: { name: tool.mcp!.tool, description: tool.description, inputSchema: {} },
        defHash: tool.mcp!.defHash,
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

describe("Lane F follow-ups", () => {
  test("withEntryRegistry attaches hidden MCP lookup without changing version", () => {
    const base = defaultRegistry();
    const real = makeMcpTool();
    const mcp = makeFakeMcp(real);
    const withoutMcp = withEntryRegistry({ registry: base });
    expect(withoutMcp.registry).toBe(base);
    const withMcp = withEntryRegistry({ registry: base, mcp });
    expect(withMcp.registry.version).toBe(base.version);
    expect(getTool(withMcp.registry, real.name)).toBe(real);
  });

  test("drainHeld omits approvalId in heldReplay when action.held was an mcp-server card", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const store = new SessionStore(db);
      const session = store.create({ projectRoot: root, mode: "build" });
      const turnRun = store.beginTurn(session.sessionId);
      startRun(db, turnRun.runId, { tier: "direct" });
      const prop = appendEvent(db, turnRun.runId, "tool.proposed", { nodeId: "n1", tool: "demo__ping", args: {} }, { actor: "model" });
      const digest = callStateDigest({ tool: "demo__ping", args: {}, abs: undefined, scope: { projectRoot: root, allowedRoots: [], stateDir } });
      const held = appendEvent(
        db,
        turnRun.runId,
        "action.held",
        {
          nodeId: "n1",
          tool: "demo__ping",
          proposalId: prop.id,
          argHash: argHash("demo__ping", {}),
          argsFrom: "log",
          exactHash: sha256Hex("{}"),
          stateDigest: digest,
          askKind: "tool",
          reason: "server card",
          outsideItem: { kind: "mcp-server", name: "demo", hash: "a".repeat(64) },
        },
        { parentId: prop.id, actor: "kernel" },
      );
      appendEvent(db, session.sessionId, "held.answered", { heldId: held.id, decision: "yes" }, { actor: "user" });
      const rec = store.get(session.sessionId)!;

      const deps = {
        db,
        stateDir,
        sessions: store,
        fanout: new Fanout({ db, sessions: store }),
        catalog: defaultCatalog(),
        loadConfig: () => ({}),
      } as unknown as SessionDeps;

      const started = drainHeld(deps, rec);
      expect(started).toBe(true);
      expect(rec.turn?.execBase.heldReplay).toEqual({});
      await rec.turn?.settled;
    } finally {
      db.close();
    }
  });

  test("model-turn passes isMcpTool to verifyStaticMaxSurface", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const real = makeMcpTool();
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
      const mcp = makeFakeMcp(real);
      const provider = createStubProvider([
        stubTurn({
          text: "",
          control: {
            emitSubgraph: {
              id: "sub-mcp",
              version: "1.0.0",
              tier: "auto",
              entryNodeId: "a1",
              nodes: [{ id: "a1", kind: "act", tool: real.name, args: {}, declaredEffectClass: "opaque" }],
              edges: [],
              planEnvelope: { allowedTools: [real.name], maxEffectClass: "opaque" },
            },
          },
          finish: "stop",
        }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "mt-sub-mcp",
        tier: "auto",
        prompt: "emit sub",
        maxSurface: {
          maxNodes: 4,
          maxEdges: 4,
          maxDepth: 2,
          maxEffectClass: "opaque",
          allowedTools: [MCP_CALL_TOOL],
        },
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-mt-sub", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(out.events.some((e) => e.kind === "subgraph.emitted")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("toolset-swap keeps mcpServers and mcpShownInFull, and stays byte-identical without servers", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const real = makeMcpTool();
      const registry = defaultRegistry();
      const manifest = buildReActGraph({ id: "swap-mcp", prompt: "hi" });
      const desugared = desugarManifest(manifest, { projectRoot: root, registry });

      const makeRc = (runId: string, mcp?: McpSet) => {
        startRun(db, runId, { tier: "direct" });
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
          { mode: "build", projectRoot: root, stateDir, registry, ...(mcp ? { mcp } : {}) },
          {},
          new Set(),
          Date.now(),
        );
        rc.pendingToolsets = ["web-test"];
        return rc;
      };

      const provider = createStubProvider([]);
      const rcNoMcp = makeRc("r-swap-nomcp");
      await maybeSwapToolsets(rcNoMcp, provider, "n1", new AbortController().signal, null, []);
      const expectedNoMcp = compilePrefix(activeRegistry(registry, ["web-test"]), {
        contract: {
          tier: desugared.tier,
          allowedTools: desugared.planEnvelope.allowedTools,
          maxEffectClass: desugared.planEnvelope.maxEffectClass,
          allowOutsideRoot: desugared.planEnvelope.allowOutsideRoot === true,
          ...(desugared.caps.maxLoopIterations !== undefined ? { maxLoopIterations: desugared.caps.maxLoopIterations } : {}),
          maxToolsPerTurn: desugared.caps.maxToolsPerTurn,
          activeToolsets: ["web-test"],
        },
        nodeProfile: desugared.profile,
      });
      expect(readDbBlob(db, rcNoMcp.prefix!.ref).toString("utf8")).toBe(expectedNoMcp);

      const mcp = makeFakeMcp(real, [{ name: "github", purpose: "issues" }], [real]);
      const rcWithMcp = makeRc("r-swap-mcp", mcp);
      await maybeSwapToolsets(rcWithMcp, provider, "n1", new AbortController().signal, null, []);
      const swappedBytes = readDbBlob(db, rcWithMcp.prefix!.ref).toString("utf8");
      const parsed = JSON.parse(swappedBytes) as { system: string; tools: { function: { name: string } }[] };
      expect(parsed.system).toContain("- github: issues");
      expect(parsed.tools.some((t) => t.function.name === real.name)).toBe(true);
    } finally {
      db.close();
    }
  });
});
