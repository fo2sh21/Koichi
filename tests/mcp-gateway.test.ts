import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { makeScriptCaller } from "../src/codemode/caller.ts";
import { isScriptTool, scriptToolNames } from "../src/codemode/profile.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";
import { alwaysAsks, sessionGrantRefused, sessionRepeatRefused } from "../src/daemon/sessions/session-allow-rule.ts";
import { check } from "../src/gateway/gateway.ts";
import { argHash, recordDenial, recordGrant } from "../src/gateway/grants.ts";
import { DEFAULT_TABLE, mergePermissions } from "../src/gateway/permissions/index.ts";
import { reviewerMayAnswer } from "../src/gateway/review/scope.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { defaultRegistry, type ToolRegistry } from "../src/tools/registry.ts";

function makeMcpTool(name = "github__list_issues", defHash = "hash-v1"): ToolDef {
  const [server, tool] = name.split("__");
  return {
    name,
    mcp: { server: server!, tool: tool!, defHash },
    description: "List issues from GitHub.",
    inputSchema: z.strictObject({ repo: z.string().optional() }),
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
    run: async () => ({ ok: true }),
  };
}

function withHidden(base: ToolRegistry, ...hiddenTools: ToolDef[]): ToolRegistry {
  const map = new Map(hiddenTools.map((t) => [t.name, t]));
  return Object.freeze({
    ...base,
    hidden: (name: string) => map.get(name),
  });
}

function makeTempProject(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "lma-mcp-gw-"));
  writeFileSync(join(root, "a.txt"), "hello");
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

describe("MCP gateway mode matrix", () => {
  test("build asks, smart goes to reviewer, auto allows, plan denies with clear reason", () => {
    const { root, cleanup } = makeTempProject();
    try {
      const tool = makeMcpTool();
      const registry = withHidden(defaultRegistry(), tool);

      const buildV = check(tool.name, { repo: "a/b" }, { mode: "build", projectRoot: root, registry });
      expect(buildV.verdict).toBe("ask");
      expect(buildV.askScope).toBe("always_ask_class");

      const smartV = check(tool.name, { repo: "a/b" }, { mode: "build", smart: true, projectRoot: root, registry });
      expect(smartV.verdict).toBe("ask");
      expect(smartV.permission?.value).toBe("review");
      expect(reviewerMayAnswer(smartV)).toBe(true);

      const autoV = check(tool.name, { repo: "a/b" }, { mode: "build", autoTier: true, projectRoot: root, registry });
      expect(autoV.verdict).toBe("allow");

      const planV = check(tool.name, { repo: "a/b" }, { mode: "plan", projectRoot: root, registry });
      expect(planV.verdict).toBe("deny");
      expect(planV.reason).toContain("plan mode");

      const planAutoV = check(tool.name, { repo: "a/b" }, { mode: "plan", autoTier: true, projectRoot: root, registry });
      expect(planAutoV.verdict).toBe("deny");
      expect(planAutoV.reason).toContain("plan mode");
    } finally {
      cleanup();
    }
  });
});

describe("class rules never allow a server tool", () => {
  test("approvals.allow with opaque is ignored; exact tool rule works; deny on class still denies", () => {
    const { root, cleanup } = makeTempProject();
    try {
      const tool = makeMcpTool();
      const registry = withHidden(defaultRegistry(), tool);

      const buildClass = check(tool.name, {}, { mode: "build", projectRoot: root, registry, approvalsAllow: ["opaque"] });
      expect(buildClass.verdict).toBe("ask");

      const smartClass = check(tool.name, {}, { mode: "build", smart: true, projectRoot: root, registry, approvalsAllow: ["opaque"] });
      expect(smartClass.verdict).toBe("ask");
      expect(smartClass.permission?.value).toBe("review");
      expect(reviewerMayAnswer(smartClass)).toBe(true);

      const buildExact = check(tool.name, {}, { mode: "build", projectRoot: root, registry, approvalsAllow: [tool.name] });
      expect(buildExact.verdict).toBe("allow");
      expect(buildExact.autoApprovedBy).toBe(tool.name);

      const smartExact = check(tool.name, {}, { mode: "build", smart: true, projectRoot: root, registry, approvalsAllow: [tool.name] });
      expect(smartExact.verdict).toBe("allow");
      expect(smartExact.autoApprovedBy).toBe(tool.name);

      const allowTable = mergePermissions(DEFAULT_TABLE, {
        build: { cmdRisky: "allow", irreversible: "allow" },
        smart: { cmdRisky: "allow", irreversible: "allow" },
        plan: { cmdRisky: "allow", irreversible: "allow" },
      });
      expect(check(tool.name, {}, { mode: "build", projectRoot: root, registry, permissions: allowTable }).verdict).toBe("ask");
      const smartTableV = check(tool.name, {}, { mode: "build", smart: true, projectRoot: root, registry, permissions: allowTable });
      expect(smartTableV.verdict).toBe("ask");
      expect(smartTableV.permission?.value).toBe("review");
      expect(reviewerMayAnswer(smartTableV)).toBe(true);
      expect(check(tool.name, {}, { mode: "plan", projectRoot: root, registry, permissions: allowTable }).verdict).toBe("deny");

      const denyTable = mergePermissions(DEFAULT_TABLE, {
        build: { cmdRisky: "deny" },
        smart: { cmdRisky: "deny" },
        auto: { cmdRisky: "deny" },
      });
      expect(check(tool.name, {}, { mode: "build", projectRoot: root, registry, permissions: denyTable }).verdict).toBe("deny");
      expect(check(tool.name, {}, { mode: "build", smart: true, projectRoot: root, registry, permissions: denyTable }).verdict).toBe("deny");
      expect(check(tool.name, {}, { mode: "build", autoTier: true, projectRoot: root, registry, permissions: denyTable }).verdict).toBe("deny");
    } finally {
      cleanup();
    }
  });

  test("non-MCP tools keep existing approvals.allow and permission table behavior", () => {
    const { root, cleanup } = makeTempProject();
    try {
      const registry = defaultRegistry();
      const readV = check("read_file", { path: "a.txt" }, { mode: "build", projectRoot: root, registry });
      expect(readV.verdict).toBe("allow");

      const fakeOpaque: ToolDef = {
        name: "local_opaque_tool",
        description: "Non-MCP opaque test tool.",
        inputSchema: z.strictObject({}),
        schemaVersion: 1,
        tier: "opaque",
        effectClass: "opaque",
        reversibility: "reversible",
        validate: () => null,
        run: async () => "ok",
      };
      const regWithOpaque = withHidden(registry, fakeOpaque);
      const classAllow = check("local_opaque_tool", {}, { mode: "build", projectRoot: root, registry: regWithOpaque, approvalsAllow: ["opaque"] });
      expect(classAllow.verdict).toBe("allow");
      expect(classAllow.autoApprovedBy).toBe("opaque");
    } finally {
      cleanup();
    }
  });
});

describe("one-tool allow tied to defHash", () => {
  test("session grant with matching defHash allows in build and smart; wrong/missing hash asks", () => {
    const { root, cleanup } = makeTempProject();
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const toolV1 = makeMcpTool("github__list_issues", "hash-v1");
      const toolV2 = makeMcpTool("github__list_issues", "hash-v2");
      const regV1 = withHidden(defaultRegistry(), toolV1);
      const regV2 = withHidden(defaultRegistry(), toolV2);

      // Class grant and unhashed tool grant must NOT match.
      recordGrant(db, "r1", { scope: "run", tool: toolV1.name, grantKey: "opaque", taint: false, registryVersion: regV1.version }, "user");
      recordGrant(db, "r1", { scope: "run", tool: toolV1.name, grantKey: toolV1.name, taint: false, registryVersion: regV1.version }, "user");
      expect(check(toolV1.name, {}, { mode: "build", projectRoot: root, registry: regV1, db, runId: "r1" }).verdict).toBe("ask");
      expect(check(toolV1.name, {}, { mode: "build", smart: true, projectRoot: root, registry: regV1, db, runId: "r1" }).verdict).toBe("ask");

      // Matching defHash grant allows in build and smart.
      const g = recordGrant(db, "r1", { scope: "run", tool: toolV1.name, grantKey: `${toolV1.name}#hash-v1`, taint: false, registryVersion: regV1.version }, "user");
      const buildV = check(toolV1.name, {}, { mode: "build", projectRoot: root, registry: regV1, db, runId: "r1" });
      expect(buildV.verdict).toBe("allow");
      expect(buildV.grantEventId).toBe(g.id);

      const smartV = check(toolV1.name, {}, { mode: "build", smart: true, projectRoot: root, registry: regV1, db, runId: "r1" });
      expect(smartV.verdict).toBe("allow");
      expect(smartV.grantEventId).toBe(g.id);

      // Changed definition no longer matches.
      expect(check(toolV2.name, {}, { mode: "build", projectRoot: root, registry: regV2, db, runId: "r1" }).verdict).toBe("ask");
      expect(check(toolV2.name, {}, { mode: "build", smart: true, projectRoot: root, registry: regV2, db, runId: "r1" }).verdict).toBe("ask");
    } finally {
      db.close();
      cleanup();
    }
  });

  test("mcpAllowed allows in build and smart for matching defHash, never overrides deny/plan/prior denial", () => {
    const { root, cleanup } = makeTempProject();
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const toolV1 = makeMcpTool("github__list_issues", "hash-v1");
      const toolV2 = makeMcpTool("github__list_issues", "hash-v2");
      const regV1 = withHidden(defaultRegistry(), toolV1);
      const regV2 = withHidden(defaultRegistry(), toolV2);
      const mcpAllowed = (tool: string, defHash: string) => tool === toolV1.name && defHash === "hash-v1";

      const buildV = check(toolV1.name, {}, { mode: "build", projectRoot: root, registry: regV1, mcpAllowed });
      expect(buildV.verdict).toBe("allow");
      expect(buildV.autoApprovedBy).toBe("mcp-allow");

      const smartV = check(toolV1.name, {}, { mode: "build", smart: true, projectRoot: root, registry: regV1, mcpAllowed });
      expect(smartV.verdict).toBe("allow");
      expect(smartV.autoApprovedBy).toBe("mcp-allow");

      // Changed definition no longer matches.
      expect(check(toolV2.name, {}, { mode: "build", projectRoot: root, registry: regV2, mcpAllowed }).verdict).toBe("ask");

      // Never overrides plan mode.
      expect(check(toolV1.name, {}, { mode: "plan", projectRoot: root, registry: regV1, mcpAllowed }).verdict).toBe("deny");

      // Never overrides permission deny.
      const denyTable = mergePermissions(DEFAULT_TABLE, { build: { cmdRisky: "deny" }, smart: { cmdRisky: "deny" } });
      expect(check(toolV1.name, {}, { mode: "build", projectRoot: root, registry: regV1, mcpAllowed, permissions: denyTable }).verdict).toBe("deny");
      expect(check(toolV1.name, {}, { mode: "build", smart: true, projectRoot: root, registry: regV1, mcpAllowed, permissions: denyTable }).verdict).toBe("deny");

      // Never overrides prior denial.
      recordDenial(
        db,
        "r1",
        { tool: toolV1.name, grantKey: `${toolV1.name}#hash-v1`, argHash: argHash(toolV1.name, {}), registryVersion: regV1.version, human: true },
        "user",
      );
      expect(check(toolV1.name, {}, { mode: "build", projectRoot: root, registry: regV1, db, runId: "r1", mcpAllowed }).verdict).toBe("deny");
    } finally {
      db.close();
      cleanup();
    }
  });

  test("projectGrants do not allow a server tool even with matching grantKey", () => {
    const { root, cleanup } = makeTempProject();
    try {
      const tool = makeMcpTool();
      const registry = withHidden(defaultRegistry(), tool);
      const v = check(tool.name, {}, {
        mode: "build",
        projectRoot: root,
        registry,
        projectGrants: { sha256: "abc", grants: [{ tool: tool.name, grantKey: `${tool.name}#hash-v1` }] },
      });
      expect(v.verdict).toBe("ask");
    } finally {
      cleanup();
    }
  });
});

describe("allowedTools / planEnvelope for server tools", () => {
  test("server tool passes envelope when real name or mcp_call is listed; non-MCP tool cannot piggyback on mcp_call", () => {
    const { root, cleanup } = makeTempProject();
    try {
      const tool = makeMcpTool("github__list_issues", "hash-v1");
      const fake = { ...makeMcpTool("github__fake", "hash-v1"), mcp: undefined };
      const registry = withHidden(defaultRegistry(), tool, fake);
      const mcpAllowed = (name: string, hash: string) => name === tool.name && hash === "hash-v1";

      // Allowed by real name.
      expect(
        check(tool.name, {}, {
          mode: "build",
          projectRoot: root,
          registry,
          mcpAllowed,
          planEnvelope: { allowedTools: [tool.name], maxEffectClass: "opaque" },
        }).verdict,
      ).toBe("allow");

      // Allowed by mcp_call.
      expect(
        check(tool.name, {}, {
          mode: "build",
          projectRoot: root,
          registry,
          mcpAllowed,
          planEnvelope: { allowedTools: ["mcp_call"], maxEffectClass: "opaque" },
        }).verdict,
      ).toBe("allow");

      // Refused by envelope when neither real name nor mcp_call is listed (even with mcpAllowed!).
      const outsideEnv = check(tool.name, {}, {
        mode: "build",
        projectRoot: root,
        registry,
        mcpAllowed,
        planEnvelope: { allowedTools: ["read_file"], maxEffectClass: "opaque" },
      });
      expect(outsideEnv.verdict).toBe("ask");
      expect(outsideEnv.askScope).toBe("amendment");

      // Non-MCP tool cannot piggyback on mcp_call.
      const piggyback = check(fake.name, {}, {
        mode: "build",
        projectRoot: root,
        registry,
        planEnvelope: { allowedTools: ["mcp_call"], maxEffectClass: "opaque" },
      });
      expect(piggyback.verdict).toBe("ask");
      expect(piggyback.askScope).toBe("amendment");
    } finally {
      cleanup();
    }
  });
});

describe("session_grant rules for server tools", () => {
  test("session_grant is allowed for server tool calls, refused for outside items, policy_file, unknown, and other always-ask tools", () => {
    const tool = makeMcpTool();
    const registry = withHidden(defaultRegistry(), tool);

    expect(alwaysAsks(registry, "always_ask_class", { tool: tool.name, args: {} })).toBe(true);
    expect(sessionGrantRefused(registry, { askScope: "always_ask_class", kind: "tool" }, { tool: tool.name, args: {} })).toBe(false);
    expect(sessionGrantRefused(registry, { askScope: "irreversible", kind: "tool" }, { tool: tool.name, args: {} })).toBe(false);

    // Server cards (outsideItem), policy_file, and amendments stay refused.
    expect(sessionGrantRefused(registry, { askScope: "always_ask_class", outsideItem: true, kind: "tool" }, { tool: tool.name, args: {} })).toBe(true);
    expect(sessionGrantRefused(registry, { askScope: "policy_file", kind: "tool" }, { tool: tool.name, args: {} })).toBe(true);
    expect(sessionGrantRefused(registry, { askScope: "always_ask_class", kind: "amendment" }, { tool: tool.name, args: {} })).toBe(true);

    // Other always-ask tools and unknown tools stay refused.
    expect(sessionGrantRefused(registry, { askScope: "always_ask_class", kind: "tool" }, { tool: "web_fetch", args: { url: "https://example.com" } })).toBe(true);
    expect(sessionGrantRefused(registry, { askScope: "always_ask_class", kind: "tool" }, { tool: "unknown_tool", args: {} })).toBe(true);

    // Exact session repeat without defHash grant stays refused for irreversible server tools.
    expect(sessionRepeatRefused(registry, { askScope: "always_ask_class", irreversible: true }, { tool: tool.name, args: {} })).toBe(true);
  });
});

describe("code mode refuses bridge tools and tools with mcp marker", () => {
  test("isScriptTool, scriptToolNames, and caller.call/help refuse mcp_search, mcp_call, and mcp-marked tools", async () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const bridgeSearch: ToolDef = {
        name: "mcp_search",
        description: "Search server tools.",
        inputSchema: z.strictObject({ query: z.string().optional() }),
        schemaVersion: 1,
        tier: "read",
        effectClass: "read",
        validate: () => null,
        run: async () => "ok",
      };
      const bridgeCall: ToolDef = {
        name: "mcp_call",
        description: "Call server tool.",
        inputSchema: z.strictObject({ tool: z.string(), arguments: z.unknown().optional() }),
        schemaVersion: 1,
        tier: "read",
        effectClass: "read",
        validate: () => null,
        run: async () => "ok",
      };
      // Even a read-tier untainted mcp-marked tool must be refused by marker.
      const readMcp: ToolDef = {
        name: "github__read_thing",
        mcp: { server: "github", tool: "read_thing", defHash: "h1" },
        description: "Read-tier server tool.",
        inputSchema: z.strictObject({}),
        schemaVersion: 1,
        tier: "read",
        effectClass: "read",
        validate: () => null,
        run: async () => "ok",
      };
      const baseTools = [...defaultRegistry().tools.values(), bridgeSearch, bridgeCall];
      const map = new Map(baseTools.map((t) => [t.name, t]));
      const reg: ToolRegistry = Object.freeze({
        tools: map,
        version: defaultRegistry().version,
        byName: Object.freeze(Object.fromEntries(map)),
        hidden: (name: string) => (name === readMcp.name ? readMcp : undefined),
      });

      expect(isScriptTool(bridgeSearch)).toBe(false);
      expect(isScriptTool(bridgeCall)).toBe(false);
      expect(isScriptTool(readMcp)).toBe(false);
      expect(isScriptTool(reg.tools.get("read_file")!)).toBe(true);

      const allowed = ["read_file", "mcp_search", "mcp_call", readMcp.name];
      const names = scriptToolNames(reg, allowed);
      expect(names).toContain("read_file");
      expect(names).not.toContain("mcp_search");
      expect(names).not.toContain("mcp_call");
      expect(names).not.toContain(readMcp.name);

      // Even if a registry mistakenly puts an mcp-marked tool inside tools, scriptToolNames excludes it.
      const leakyMap = new Map(map);
      leakyMap.set(readMcp.name, readMcp);
      const leakyReg: ToolRegistry = Object.freeze({
        tools: leakyMap,
        version: reg.version,
        byName: Object.freeze(Object.fromEntries(leakyMap)),
      });
      expect(scriptToolNames(leakyReg, allowed)).not.toContain(readMcp.name);

      const rc = {
        db,
        runId: "r1",
        opts: { registry: leakyReg, projectRoot: tmpdir() },
        activeToolsets: undefined,
        currentEnvelope: { allowedTools: allowed, maxEffectClass: "opaque" },
        consecutiveFailures: 0,
        callHistory: [],
      } as unknown as RunContext;
      const caller = makeScriptCaller(rc, "n1", "c1");
      expect(caller.tools).not.toContain("mcp_search");
      expect(caller.tools).not.toContain("mcp_call");
      expect(caller.tools).not.toContain(readMcp.name);

      for (const blocked of ["mcp_search", "mcp_call", readMcp.name]) {
        let caught: Error | undefined;
        try {
          await caller.call(blocked, {});
        } catch (e) {
          caught = e as Error;
        }
        expect(caught?.message).toContain("not available in run_script");
        expect(caller.help(blocked)).toContain("not available in run_script");
      }
      expect(caller.help("read_file")).toContain("read_file:");
    } finally {
      db.close();
    }
  });
});
