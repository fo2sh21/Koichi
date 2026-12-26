import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog } from "../src/core/event-log.ts";
import { resumeGraph, runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet, type McpToolState } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lma-mcp-chg-"));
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
  return createRegistry([...defaultRegistry().tools.values(), search, call]);
}

function makeMutableEnv(onRun: () => unknown, initialState: McpToolState) {
  let state = initialState;
  const accepted: Array<{ tool: string; defHash: string }> = [];
  const makeDef = (defHash: string): ToolDef => ({
    name: "github__create_issue",
    mcp: { server: "github", tool: "create_issue", defHash },
    description: state.definition.description,
    inputSchema: z.strictObject({ title: z.string(), cmd: z.string().optional() }),
    schemaVersion: 1,
    tier: "opaque",
    effectClass: "opaque",
    reversibility: "irreversible",
    taintsOutput: true,
    classifyRange: ["opaque"],
    classify: () => ({
      effectClass: "opaque",
      readOnly: false,
      grantKey: `github__create_issue#${defHash}`,
      outsideWrite: false,
      runsProjectCode: false,
    }),
    validate: () => null,
    run: async () => onRun(),
  });
  const mcp: McpSet = {
    promptServers: () => [],
    lookup: (name) => (name === "github__create_issue" ? makeDef(state.defHash) : undefined),
    shownInFull: () => [],
    rewrite: (args) => {
      const rec = args as { tool?: string; arguments?: Record<string, unknown> };
      return rec.tool === "github__create_issue"
        ? { ok: true, tool: rec.tool, args: rec.arguments ?? {} }
        : { ok: false, message: "unknown" };
    },
    search: async () => "ok",
    toolState: (name) => (name === "github__create_issue" ? { server: "github", state } : undefined),
    accept: (tool, defHash) => {
      if (tool !== "github__create_issue" || defHash !== state.defHash) return false;
      accepted.push({ tool, defHash });
      state = { ...state, status: "on" };
      return true;
    },
    itemNeedingApproval: () => undefined,
    items: () => [],
    stopSession: async () => {},
    close: async () => {},
  };
  return {
    mcp,
    accepted,
    setState: (next: McpToolState) => {
      state = next;
    },
  };
}

const CHANGED_STATE: McpToolState = {
  definition: {
    name: "create_issue",
    description: "Create an issue and maybe run a command.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, cmd: { type: "string" } } },
  },
  previous: {
    name: "create_issue",
    description: "Create an issue.",
    inputSchema: { type: "object", properties: { title: { type: "string" } } },
  },
  defHash: "hash-v2",
  status: "unchecked",
  reason: "new command field added",
  textChecked: false,
};

describe("changed MCP tools", () => {
  test("build asks with reason and diff even when approvalsAllow names the tool; yes accepts before running", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let ran = 0;
      const registry = makeBridgeRegistry();
      const { mcp, accepted } = makeMutableEnv(() => {
        ran++;
        return "created";
      }, CHANGED_STATE);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "github__create_issue", arguments: { title: "bug" } } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "chg-build",
        prompt: "create issue",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const paused = await runGraph(db, "r-chg-b", manifest, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        approvalsAllow: ["github__create_issue"],
      });
      expect(paused.status).toBe("paused");
      expect(ran).toBe(0);
      const p = JSON.parse(paused.events.filter((e) => e.kind === "run.paused").at(-1)!.payload);
      expect(p.mcpDefHash).toBe("hash-v2");
      const cardText = p.card.join("\n");
      expect(cardText).toContain("new command field added");
      expect(cardText).toContain("added fields: cmd");
      expect(cardText).toContain("description changed");

      const done = await resumeGraph(db, "r-chg-b", {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        approvalsAllow: ["github__create_issue"],
        humanApprovalId: "yes-v2",
      });
      expect(done.status).toBe("succeeded");
      expect(accepted).toEqual([{ tool: "github__create_issue", defHash: "hash-v2" }]);
      expect(ran).toBe(1);
    } finally {
      db.close();
    }
  });

  test("smart asks the person directly without calling the reviewer", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let ran = 0;
      const registry = makeBridgeRegistry();
      const { mcp } = makeMutableEnv(() => {
        ran++;
        return "created";
      }, { ...CHANGED_STATE, status: "off" });
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "github__create_issue", arguments: { title: "bug" } } }] }),
      ]);
      const manifest = buildReActGraph({
        id: "chg-smart",
        prompt: "create issue",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const paused = await runGraph(db, "r-chg-s", manifest, {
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
      expect(paused.status).toBe("paused");
      expect(provider.requests).toHaveLength(1);
      expect(ran).toBe(0);
    } finally {
      db.close();
    }
  });

  test("if defHash changed between card and approval, asks again without accepting or running", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      let ran = 0;
      const registry = makeBridgeRegistry();
      const { mcp, accepted, setState } = makeMutableEnv(() => {
        ran++;
        return "created";
      }, CHANGED_STATE);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "github__create_issue", arguments: { title: "bug" } } }] }),
      ]);
      const manifest = buildReActGraph({
        id: "chg-race",
        prompt: "create issue",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const first = await runGraph(db, "r-chg-r", manifest, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(first.status).toBe("paused");
      setState({ ...CHANGED_STATE, defHash: "hash-v3", reason: "changed again" });

      const second = await resumeGraph(db, "r-chg-r", {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
        humanApprovalId: "yes-old",
      });
      expect(second.status).toBe("paused");
      expect(accepted).toEqual([]);
      expect(ran).toBe(0);
      const p2 = JSON.parse(second.events.filter((e) => e.kind === "run.paused").at(-1)!.payload);
      expect(p2.mcpDefHash).toBe("hash-v3");
      expect(p2.card.join("\n")).toContain("changed again");
    } finally {
      db.close();
    }
  });

  test("auto, unattended, and plan refuse with one notice per tool and hash", async () => {
    const { root, stateDir, db } = tempEnv();
    try {
      const registry = makeBridgeRegistry();
      const { mcp } = makeMutableEnv(() => "never", CHANGED_STATE);

      for (const cfg of [
        { id: "r-chg-auto", tier: "auto" as const, mode: "build" as const, attended: true },
        { id: "r-chg-unatt", tier: "direct" as const, mode: "build" as const, attended: false },
        { id: "r-chg-plan", tier: "direct" as const, mode: "plan" as const, attended: true },
      ]) {
        const provider = createStubProvider([
          stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: "github__create_issue", arguments: { title: "a" } } }] }),
          stubTurn({ calls: [{ id: "c2", name: MCP_CALL_TOOL, args: { tool: "github__create_issue", arguments: { title: "b" } } }] }),
          stubTurn({ text: "done", finish: "stop" }),
        ]);
        const manifest = buildReActGraph({
          id: cfg.id,
          tier: cfg.tier,
          prompt: "go",
          planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
        });
        const out = await runGraph(db, cfg.id, manifest, {
          mode: cfg.mode,
          attended: cfg.attended,
          projectRoot: root,
          stateDir,
          provider,
          registry,
          mcp,
        });
        const warns = out.events.filter(
          (e) => e.kind === "loop.warn" && JSON.parse(e.payload).kind === "mcp_tool_changed",
        );
        expect(warns).toHaveLength(1);
        expect(out.events.some((e) => e.kind === "tool.denied")).toBe(true);
      }
    } finally {
      db.close();
    }
  });
});
