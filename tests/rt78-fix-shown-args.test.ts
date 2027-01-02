import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog } from "../src/core/event-log.ts";
import { rewriteMcpProposal } from "../src/graph/engine/mcp-rewrite.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import type { McpSet } from "../src/mcp/types.ts";
import type { OutsideItem } from "../src/outside/item.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { jsonSchemaInput } from "../src/tools/json-schema-input.ts";
import { createRegistry, type ToolRegistry } from "../src/tools/registry.ts";
import type { ToolDef } from "../src/tools/contracts.ts";

describe("direct calls to shown-in-full server tools get argument correction", () => {
  test("a shown-in-full server tool call corrects obvious type slips", async () => {
    const root = mkdtempSync(join(tmpdir(), "rt78-fix-shown-"));
    const db = openLog(join(root, "runs.db"));
    try {
      mkdirSync(join(root, "state"), { recursive: true });
      const calls: unknown[] = [];
      const real: ToolDef = {
        name: "github__list_issues",
        mcp: { server: "github", tool: "list_issues", defHash: "h1" },
        description: "List issues.",
        inputSchema: jsonSchemaInput({
          type: "object",
          properties: { repo: { type: "string" }, limit: { type: "number" } },
          required: ["repo"],
        }),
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
        run: async (args) => {
          calls.push(args);
          return { ok: true };
        },
      };
      const mcp: McpSet = {
        promptServers: () => [],
        lookup: (name) => (name === real.name ? real : undefined),
        shownInFull: () => [real],
        rewrite: (args) => {
          const rec = args as { tool?: string; arguments?: { repo?: string; limit?: string | number } };
          if (rec.tool !== real.name || !rec.arguments?.repo) return { ok: false, message: "bad args" };
          return { ok: true, tool: real.name, args: { repo: rec.arguments.repo, limit: Number(rec.arguments.limit) } };
        },
        search: async () => "ok",
        toolState: () => ({
          server: "github",
          state: {
            definition: {
              name: "list_issues",
              description: "List issues.",
              inputSchema: { type: "object", properties: { repo: { type: "string" }, limit: { type: "number" } }, required: ["repo"] },
            },
            defHash: "h1",
            status: "on",
            textChecked: true,
          },
        }),
        accept: () => true,
        itemNeedingApproval: () => undefined,
        items: () => [{ kind: "mcp-server", name: "github" } as OutsideItem],
        stopSession: async () => {},
        close: async () => {},
      };
      const catalog = defaultCatalog();
      const registry = catalog.withMcp(catalog.base, mcp);
      expect(registry.tools.has(real.name)).toBe(true);
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "d1", name: real.name, args: { repo: "a/b", limit: "7" } }] }),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "rt78-fix-shown",
        tier: "auto",
        prompt: "list issues",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const outcome = await runGraph(db, "r-shown", manifest, {
        mode: "build",
        projectRoot: root,
        stateDir: join(root, "state"),
        provider,
        registry,
        mcp,
      });
      expect(outcome.events.some((e) => e.kind === "tool.denied")).toBe(false);
      expect(calls).toEqual([{ repo: "a/b", limit: 7 }]);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a built-in tool with the same name as a server tool is never rewritten", () => {
    let rewrites = 0;
    const builtin: ToolDef = {
      name: "github__list_issues",
      description: "Built-in.",
      inputSchema: z.strictObject({ repo: z.string() }),
      schemaVersion: 1,
      tier: "read",
      effectClass: "read",
      validate: () => null,
      run: async () => "ok",
    };
    const registry: ToolRegistry = createRegistry([builtin]);
    const serverTool: ToolDef = {
      ...builtin,
      mcp: { server: "github", tool: "list_issues", defHash: "h1" },
    };
    const mcp = {
      lookup: (name: string) => (name === serverTool.name ? serverTool : undefined),
      rewrite: () => {
        rewrites++;
        return { ok: true as const, tool: builtin.name, args: { repo: "a/b" } };
      },
    } as unknown as McpSet;
    const proposal = { tool: builtin.name, args: { repo: "a/b" } };
    expect(rewriteMcpProposal(proposal, mcp, registry)).toEqual(proposal);
    expect(rewrites).toBe(0);
  });
});
