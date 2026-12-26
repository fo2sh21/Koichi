import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog } from "../src/core/event-log.ts";
import { checkChangedMcpTool } from "../src/graph/engine/mcp-gate.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";
import { check } from "../src/gateway/gateway.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import type {McpToolState} from "../src/mcp/types.ts";
import { resolveCliLiveOptions } from "../src/runtime/cli-live.ts";
import { loadCliOperatorConfig, trustCliProject } from "../src/runtime/operator-setup.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { defaultRegistry, type ToolRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
const saved = process.env[USER_CONFIG_ENV];

afterEach(() => {
  if (saved === undefined) delete process.env[USER_CONFIG_ENV];
  else process.env[USER_CONFIG_ENV] = saved;
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-approvals-config-")));
  dirs.push(base);
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const userConfig = join(base, "config.json");
  const serverProg = join(base, "dummy-server.mjs");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(projectRoot, ".koichi"), { recursive: true });
  writeFileSync(serverProg, "// never started\n");
  process.env[USER_CONFIG_ENV] = userConfig;
  return { base, stateDir, projectRoot, userConfig, serverProg };
}

function writeUser(env: ReturnType<typeof makeEnv>, value: unknown): void {
  writeFileSync(env.userConfig, JSON.stringify(value));
}

function writeProject(env: ReturnType<typeof makeEnv>, name: "config.json" | "config.local.json", value: unknown): void {
  writeFileSync(join(env.projectRoot, ".koichi", name), JSON.stringify(value));
}

function mcpTool(name: string, defHash: string): ToolDef {
  const [server, tool] = name.split("__");
  return {
    name,
    mcp: { server: server!, tool: tool!, defHash },
    description: "Server tool.",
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
    run: async () => ({ ok: true }),
  };
}

function withHidden(tool: ToolDef): ToolRegistry {
  return Object.freeze({ ...defaultRegistry(), hidden: (name: string) => (name === tool.name ? tool : undefined) });
}

describe("approvals.allow rules that name an MCP tool", () => {
  test("keeps a rule from the user config for a configured or remembered server, and warns for others", () => {
    const env = makeEnv();
    openDefinitionStore(env.stateDir).remember("old", "item-1", {
      protocol: "legacy",
      tools: [{ name: "tool", description: "Old tool.", inputSchema: { type: "object" } }],
      resources: [],
    });
    writeUser(env, {
      approvals: { allow: ["s__ping", "old__tool", "ghost__missing", "write_file"] },
      mcp: { servers: { s: { command: env.serverProg, args: [] } } },
    });
    const op = loadCliOperatorConfig(env.stateDir, env.projectRoot, defaultCatalog().knownTools);
    expect(op.approvalsAllow).toEqual(["s__ping", "old__tool", "write_file"]);
    expect(op.warnings).toEqual(['approvals.allow: unknown tool or effect class "ghost__missing", ignored']);
  });

  test("the live options path shared by the CLI and the daemon keeps the rule", () => {
    const env = makeEnv();
    writeUser(env, {
      approvals: { allow: ["s__ping"] },
      mcp: { servers: { s: { command: env.serverProg, args: [] } } },
    });
    const live = resolveCliLiveOptions(defaultCatalog(), [], env.stateDir, env.projectRoot);
    expect(live.ok).toBe(true);
    if (!live.ok) return;
    expect(live.op.approvalsAllow).toEqual(["s__ping"]);
    expect(live.op.warnings).toEqual([]);
  });

  test("keeps a user rule for a server defined in the project config", () => {
    const env = makeEnv();
    writeUser(env, {
      approvals: { allow: ["proj__echo"] },
      mcp: { servers: { s: { command: env.serverProg, args: [] } } },
    });
    writeProject(env, "config.json", { mcp: { servers: { proj: { command: env.serverProg, args: [] } } } });
    trustCliProject(env.stateDir, env.projectRoot);
    const op = loadCliOperatorConfig(env.stateDir, env.projectRoot, defaultCatalog().knownTools);
    expect(op.approvalsAllow).toEqual(["proj__echo"]);
    expect(op.warnings).toEqual([]);
  });

  test("a project config cannot allow an MCP tool, while its ordinary tool rules keep working", () => {
    const env = makeEnv();
    writeUser(env, {
      instructions: "u",
      mcp: { servers: { s: { command: env.serverProg, args: [] } } },
    });
    writeProject(env, "config.json", {
      instructions: "p",
      approvals: { allow: ["s__ping"] },
      mcp: { servers: { proj: { command: env.serverProg, args: [] } } },
    });
    trustCliProject(env.stateDir, env.projectRoot);
    const shared = loadCliOperatorConfig(env.stateDir, env.projectRoot, defaultCatalog().knownTools);
    expect(shared.approvalsAllow).toBeUndefined();
    expect(shared.warnings.some((w) => w.includes("approvals is only read from the user file"))).toBe(true);

    writeProject(env, "config.local.json", { approvals: { allow: ["s__ping", "proj__echo", "write_file"] } });
    const local = loadCliOperatorConfig(env.stateDir, env.projectRoot, defaultCatalog().knownTools);
    expect(local.approvalsAllow).toEqual(["write_file"]);
    expect(local.warnings.filter((w) => w.includes("approvals.allow"))).toEqual([
      'approvals.allow: "s__ping" can only allow a server tool from your own config, ignored',
      'approvals.allow: "proj__echo" can only allow a server tool from your own config, ignored',
    ]);
  });

  test("an untrusted project config adds nothing", () => {
    const env = makeEnv();
    writeUser(env, { instructions: "u", mcp: { servers: { s: { command: env.serverProg, args: [] } } } });
    writeProject(env, "config.local.json", { approvals: { allow: ["s__ping"] } });
    const op = loadCliOperatorConfig(env.stateDir, env.projectRoot, defaultCatalog().knownTools);
    expect(op.approvalsAllow).toBeUndefined();
    expect(op.warnings.some((w) => w.includes("project config not trusted"))).toBe(true);
  });
});

describe("a loaded rule naming a server tool still follows the gateway rules", () => {
  test("keeps an on tool allowed in build, never covers a class rule, and plan mode still refuses", () => {
    const env = makeEnv();
    writeUser(env, {
      approvals: { allow: ["github__list_issues", "opaque"] },
      mcp: { servers: { github: { command: env.serverProg, args: [] } } },
    });
    const op = loadCliOperatorConfig(env.stateDir, env.projectRoot, defaultCatalog().knownTools);
    expect(op.approvalsAllow).toEqual(["github__list_issues", "opaque"]);
    const tool = mcpTool("github__list_issues", "h1");
    const registry = withHidden(tool);
    const build = check(tool.name, {}, { mode: "build", projectRoot: env.projectRoot, registry, approvalsAllow: op.approvalsAllow });
    expect(build.verdict).toBe("allow");
    expect(build.autoApprovedBy).toBe("github__list_issues");
    const plan = check(tool.name, {}, { mode: "plan", projectRoot: env.projectRoot, registry, approvalsAllow: op.approvalsAllow });
    expect(plan.verdict).toBe("deny");
    expect(plan.reason).toContain("plan mode");

    const classOnly = check(tool.name, {}, { mode: "build", projectRoot: env.projectRoot, registry, approvalsAllow: ["opaque"] });
    expect(classOnly.verdict).toBe("ask");
  });

  test("does not cover a tool that is off", () => {
    const env = makeEnv();
    const db = openLog(":memory:");
    try {
      const tool = mcpTool("github__list_issues", "h1");
      const registry = withHidden(tool);
      const verdict = check(tool.name, {}, {
        mode: "build",
        projectRoot: env.projectRoot,
        registry,
        approvalsAllow: ["github__list_issues"],
      });
      expect(verdict.verdict).toBe("allow");
      const state: McpToolState = {
        definition: { name: "list_issues", description: "List.", inputSchema: { type: "object" } },
        defHash: "h1",
        status: "off",
        reason: "looks bad",
        textChecked: false,
      };
      const rc = {
        db,
        runId: "r-none",
        opts: {
          mode: "build",
          attended: true,
          sessionId: "s1",
          mcp: { toolState: () => ({ server: "github", state }) },
        },
        desugared: { tier: "direct" },
      } as unknown as RunContext;
      const changed = checkChangedMcpTool(rc, tool.name, verdict, undefined);
      expect(changed?.verdict.verdict).toBe("ask");
      expect(changed?.verdict.reason).toContain("turned off");
    } finally {
      db.close();
    }
  });
});
