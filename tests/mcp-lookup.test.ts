import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { createToolCatalog } from "../src/tools/catalog.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { defaultRegistry, getTool, type ToolRegistry } from "../src/tools/registry.ts";
import { effectiveRegistry } from "../src/tools/toolsets.ts";

function makeMcpTool(name = "github__list_issues", defHash = "hash1"): ToolDef {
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

function withHidden(base: ToolRegistry, hiddenTool: ToolDef): ToolRegistry {
  return Object.freeze({
    ...base,
    hidden: (name: string) => (name === hiddenTool.name ? hiddenTool : undefined),
  });
}

describe("hidden tool carry-over across registry rebuilds", () => {
  test("effectiveRegistry preserves hidden with an active toolset without changing version or tools", () => {
    const serverTool = makeMcpTool();
    const base = defaultRegistry();
    const regWithHidden = withHidden(base, serverTool);

    expect(regWithHidden.version).toBe(base.version);
    expect(regWithHidden.tools.has(serverTool.name)).toBe(false);
    expect(Object.hasOwn(regWithHidden.byName, serverTool.name)).toBe(false);
    expect(getTool(regWithHidden, serverTool.name)).toBe(serverTool);

    const rebuilt = effectiveRegistry(regWithHidden, ["web-test"]);
    expect(rebuilt).not.toBe(regWithHidden);
    expect(rebuilt.version).toBe(base.version);
    expect(rebuilt.tools.has(serverTool.name)).toBe(false);
    expect(Object.hasOwn(rebuilt.byName, serverTool.name)).toBe(false);
    expect(getTool(rebuilt, serverTool.name)).toBe(serverTool);
  });

  test("withSkill, withGuide, forCodeGraph, and createToolCatalog preserve hidden", () => {
    const serverTool = makeMcpTool();
    const regWithHidden = withHidden(defaultRegistry(), serverTool);
    const catalog = createToolCatalog(regWithHidden);

    const skilled = catalog.withSkill(regWithHidden, true);
    expect(skilled).not.toBe(regWithHidden);
    expect(skilled.tools.has(serverTool.name)).toBe(false);
    expect(getTool(skilled, serverTool.name)).toBe(serverTool);

    const guided = catalog.withGuide(skilled, true);
    expect(guided).not.toBe(skilled);
    expect(guided.tools.has(serverTool.name)).toBe(false);
    expect(getTool(guided, serverTool.name)).toBe(serverTool);

    const cg = catalog.forCodeGraph({ enabled: true, outlineFirstRead: false });
    expect(cg).not.toBe(regWithHidden);
    expect(cg.tools.has(serverTool.name)).toBe(false);
    expect(getTool(cg, serverTool.name)).toBe(serverTool);

    const addedDef: ToolDef = {
      name: "extra_local_tool",
      added: true,
      description: "A test added tool.",
      inputSchema: z.strictObject({}),
      schemaVersion: 1,
      tier: "read",
      effectClass: "read",
      validate: () => null,
      run: async () => "ok",
    };
    const extendedCatalog = createToolCatalog(regWithHidden, [addedDef]);
    expect(extendedCatalog.base.tools.has(serverTool.name)).toBe(false);
    expect(getTool(extendedCatalog.base, serverTool.name)).toBe(serverTool);
    expect(extendedCatalog.base.tools.has("extra_local_tool")).toBe(true);
  });

  test("getTool still returns built-in tools normally", () => {
    const reg = withHidden(defaultRegistry(), makeMcpTool());
    expect(getTool(reg, "read_file")?.name).toBe("read_file");
    expect(getTool(reg, "no_such_tool")).toBeUndefined();
  });
});
