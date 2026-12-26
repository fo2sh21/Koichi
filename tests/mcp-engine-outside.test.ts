import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph, buildReActGraph } from "../src/graph/nodes.ts";
import { isHeldMcpServerApproval } from "../src/graph/engine/outside-open-ask.ts";
import { withMcpHidden } from "../src/graph/engine/mcp-registry.ts";
import { appendEvent } from "../src/core/event-log.ts";
import type { Scope } from "../src/protocol/common.ts";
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

describe("R2 two questions for server card and call", () => {
  const humanAdmin = { clientId: "h1", name: "owner", kind: "human" as const, scopes: ["admin"] as Scope[], projects: [] as string[] };

  function makeTwoQuestionEnv(onRun: () => unknown) {
    const env = tempEnv();
    const item = makeServerItem(env.root);
    const approvals = new OutsideApprovals(env.stateDir);
    const isApproved = () => approvals.isApproved(item.kind, item.name, inspectItem(item, { projectRoot: env.root }).hash);
    const real: ToolDef = {
      name: "demo__ping",
      mcp: { server: "demo", tool: "ping", defHash: "h1" },
      description: "Ping demo server.",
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
        grantKey: "demo__ping#h1",
        outsideWrite: false,
        runsProjectCode: false,
      }),
      validate: () => null,
      run: async () => onRun(),
    };
    const registry = makeBridgeRegistry();
    const mcp: McpSet = {
      promptServers: () => [],
      lookup: (name) => (isApproved() && name === real.name ? real : undefined),
      shownInFull: () => [],
      rewrite: (args) => {
        const rec = args as { tool?: string; arguments?: Record<string, unknown> };
        if (rec.tool === real.name) return { ok: true, tool: real.name, args: rec.arguments ?? {} };
        return { ok: false, message: "unknown" };
      },
      search: async () => "ok",
      toolState: (name) =>
        isApproved() && name === real.name
          ? {
              server: "demo",
              state: {
                definition: { name: "ping", description: real.description, inputSchema: {} },
                defHash: "h1",
                status: "on",
                textChecked: true,
              },
            }
          : undefined,
      accept: () => true,
      itemNeedingApproval: (tool) => (!isApproved() && tool === real.name ? item : undefined),
      items: () => [item],
      stopSession: async () => {},
      close: async () => {},
    };
    return { ...env, item, approvals, real, registry, mcp };
  }

  test("build: approve server -> second ask for call -> yes runs once", async () => {
    let calls = 0;
    const { root, stateDir, db, registry, mcp } = makeTwoQuestionEnv(() => {
      calls++;
      return { ok: true };
    });
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__ping", arguments: {} } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "r2-build-yes",
        prompt: "ping demo",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const first = await runGraph(db, "r-r2-by", manifest, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(first.status).toBe("paused");
      const p1 = JSON.parse(first.events.filter((e) => e.kind === "run.paused").at(-1)!.payload);
      expect(p1.outsideItem?.kind).toBe("mcp-server");
      expect(calls).toBe(0);

      const second = await resumeGraph(db, "r-r2-by", {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        humanApprovalId: "appr-server",
        outsideApprover: humanAdmin,
      });
      expect(second.status).toBe("paused");
      const p2 = JSON.parse(second.events.filter((e) => e.kind === "run.paused").at(-1)!.payload);
      expect(p2.outsideItem).toBeUndefined();
      expect(p2.tool).toBe("demo__ping");
      expect(calls).toBe(0);

      const done = await resumeGraph(db, "r-r2-by", {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        humanApprovalId: "appr-call",
      });
      expect(done.status).toBe("succeeded");
      expect(calls).toBe(1);
    } finally {
      db.close();
    }
  });

  test("build: approve server -> refuse call -> server gets zero requests", async () => {
    let calls = 0;
    const { root, stateDir, db, registry, mcp } = makeTwoQuestionEnv(() => {
      calls++;
      return { ok: true };
    });
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__ping", arguments: {} } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "r2-build-no",
        prompt: "ping demo",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      await runGraph(db, "r-r2-bn", manifest, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      const second = await resumeGraph(db, "r-r2-bn", {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        humanApprovalId: "appr-server",
        outsideApprover: humanAdmin,
      });
      expect(second.status).toBe("paused");
      // Simulate withEntryRegistry / caller attaching hidden lookup for resumeGrantContext (flagged in notes-f.md).
      const done = await resumeGraph(db, "r-r2-bn", {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry: withMcpHidden(registry, mcp),
        mcp,
        denyAsk: true,
        denyReason: "nope",
        denyHuman: true,
      });
      expect(done.status).toBe("succeeded");
      expect(calls).toBe(0);
    } finally {
      db.close();
    }
  });

  test("smart: approve server -> second ask for call -> yes runs once, refuse runs zero", async () => {
    let calls = 0;
    const { root, stateDir, db, registry, mcp } = makeTwoQuestionEnv(() => {
      calls++;
      return { ok: true };
    });
    try {
      const holdReviewer = () =>
        stubTurn({ text: JSON.stringify({ verdict: "hold", reason: "needs person" }), finish: "stop" });
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__ping", arguments: {} } }] }),
        holdReviewer(),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "r2-smart-yes",
        prompt: "ping demo",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const first = await runGraph(db, "r-r2-sy", manifest, {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        model: "m",
      });
      expect(first.status).toBe("paused");
      expect(JSON.parse(first.events.filter((e) => e.kind === "run.paused").at(-1)!.payload).outsideItem?.kind).toBe("mcp-server");
      expect(calls).toBe(0);

      const second = await resumeGraph(db, "r-r2-sy", {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        model: "m",
        humanApprovalId: "appr-server",
        outsideApprover: humanAdmin,
      });
      expect(second.status).toBe("paused");
      const p2 = JSON.parse(second.events.filter((e) => e.kind === "run.paused").at(-1)!.payload);
      expect(p2.outsideItem).toBeUndefined();
      expect(calls).toBe(0);

      const done = await resumeGraph(db, "r-r2-sy", {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        model: "m",
        humanApprovalId: "appr-call",
      });
      expect(done.status).toBe("succeeded");
      expect(calls).toBe(1);
    } finally {
      db.close();
    }

    let refusedCalls = 0;
    const env2 = makeTwoQuestionEnv(() => {
      refusedCalls++;
      return { ok: true };
    });
    try {
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "demo__ping", arguments: {} } }] }),
        stubTurn({ text: JSON.stringify({ verdict: "hold", reason: "needs person" }), finish: "stop" }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "r2-smart-no",
        prompt: "ping demo",
        planEnvelope: { allowedTools: [...env2.registry.tools.keys()], maxEffectClass: "opaque" },
      });
      await runGraph(env2.db, "r-r2-sn", manifest, {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot: env2.root,
        stateDir: env2.stateDir,
        provider,
        registry: env2.registry,
        mcp: env2.mcp,
        model: "m",
      });
      // Daemon-style: server approved before resumeGraph.
      env2.approvals.approve(env2.item, inspectItem(env2.item, { projectRoot: env2.root }), humanAdmin);
      const second = await resumeGraph(env2.db, "r-r2-sn", {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot: env2.root,
        stateDir: env2.stateDir,
        provider,
        registry: env2.registry,
        mcp: env2.mcp,
        model: "m",
        humanApprovalId: "appr-server-daemon",
        outsideApprover: humanAdmin,
      });
      expect(second.status).toBe("paused");
      expect(JSON.parse(second.events.filter((e) => e.kind === "run.paused").at(-1)!.payload).outsideItem).toBeUndefined();
      const done = await resumeGraph(env2.db, "r-r2-sn", {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot: env2.root,
        stateDir: env2.stateDir,
        provider,
        registry: withMcpHidden(env2.registry, env2.mcp),
        mcp: env2.mcp,
        model: "m",
        denyAsk: true,
        denyReason: "no",
        denyHuman: true,
      });
      expect(done.status).toBe("succeeded");
      expect(refusedCalls).toBe(0);
    } finally {
      env2.db.close();
    }
  });

  test("heldReplay approval for an mcp-server card does not skip asking for the call", async () => {
    let calls = 0;
    const { root, stateDir, db, item, approvals, registry, mcp } = makeTwoQuestionEnv(() => {
      calls++;
      return { ok: true };
    });
    try {
      const seen = inspectItem(item, { projectRoot: root });
      approvals.approve(item, seen, humanAdmin);
      db.query("INSERT INTO runs (id, tier, status) VALUES ('sess-1', 'direct', 'running')").run();
      const heldEv = appendEvent(
        db,
        "sess-1",
        "action.held",
        { tool: "demo__ping", outsideItem: { kind: "mcp-server", name: "demo", hash: seen.hash } },
        { actor: "kernel" },
      );
      const approvalId = `held:sess-1:h${heldEv.id}`;
      expect(isHeldMcpServerApproval(db, approvalId)).toBe(true);
      expect(isHeldMcpServerApproval(db, "normal-appr")).toBe(false);

      const manifest = buildDirectGraph({
        id: "held-replay",
        tool: "demo__ping",
        args: {},
        declaredEffectClass: "opaque",
        planEnvelope: { allowedTools: [...registry.tools.keys(), "demo__ping"], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-held-replay", manifest, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        registry: withMcpHidden(registry, mcp),
        mcp,
        heldReplay: { approvalId },
      });
      expect(out.status).toBe("paused");
      expect(calls).toBe(0);
      const p = JSON.parse(out.events.filter((e) => e.kind === "run.paused").at(-1)!.payload);
      expect(p.outsideItem).toBeUndefined();
      expect(p.tool).toBe("demo__ping");
    } finally {
      db.close();
    }
  });
});
