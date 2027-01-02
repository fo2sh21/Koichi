import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet, type McpToolState } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createRegistry, defaultRegistry, type ToolRegistry } from "../src/tools/registry.ts";
import type { ToolDef } from "../src/tools/contracts.ts";

describe("smart reviewer allow covers one MCP call", () => {
  for (const { verdict, ran, cacheHits, requests } of [
    { verdict: "allow", ran: 2, cacheHits: [false, false], requests: 5 },
    { verdict: "refuse", ran: 0, cacheHits: [false, true], requests: 3 },
  ])
  test(`two identical server calls reviewed as ${verdict}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "rt78-fix-cache-"));
    const db = openLog(join(root, "runs.db"));
    try {
      mkdirSync(join(root, "state"), { recursive: true });
      const calls: unknown[] = [];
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
      const registry: ToolRegistry = createRegistry([...defaultRegistry().tools.values(), search, call]);
      const state: McpToolState = {
        definition: {
          name: "list_items",
          description: "List items in a board.",
          inputSchema: { type: "object", properties: { board: { type: "string" } }, required: ["board"] },
        },
        defHash: "h1",
        status: "on",
        textChecked: true,
      };
      const real: ToolDef = {
        name: "github__list_items",
        mcp: { server: "github", tool: "list_items", defHash: "h1" },
        description: "List items in a board.",
        inputSchema: z.strictObject({ board: z.string() }),
        schemaVersion: 1,
        tier: "opaque",
        effectClass: "opaque",
        reversibility: "irreversible",
        taintsOutput: true,
        classifyRange: ["opaque"],
        classify: () => ({
          effectClass: "opaque",
          readOnly: false,
          grantKey: "github__list_items#h1",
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
        shownInFull: () => [],
        rewrite: (args) => {
          const rec = args as { tool?: string; arguments?: Record<string, unknown> };
          return { ok: true, tool: rec.tool!, args: rec.arguments ?? {} };
        },
        search: async () => "ok",
        toolState: () => ({ server: "github", state }),
        accept: () => true,
        itemNeedingApproval: () => undefined,
        items: () => [],
        stopSession: async () => {},
        close: async () => {},
      };
      const review = stubTurn({
        text: JSON.stringify({ verdict, reason: "user asked for board alpha", asked: true, cutMatters: false }),
        finish: "stop",
      });
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { board: "alpha" } } }] }),
        review,
        stubTurn({ calls: [{ id: "c2", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { board: "alpha" } } }] }),
        ...(verdict === "allow" ? [review] : []),
        stubTurn({ text: "done", finish: "stop" }),
      ]);
      const manifest = buildReActGraph({
        id: "rt78-fix-cache",
        prompt: "List items on board alpha.",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-cache", manifest, {
        mode: "build",
        smart: true,
        attended: true,
        projectRoot: root,
        stateDir: join(root, "state"),
        provider,
        registry,
        mcp,
        model: "m",
      });
      const reviewed = out.events
        .filter((e) => e.kind === "approval.reviewed")
        .map((e) => JSON.parse(e.payload) as { verdict?: string; cacheHit?: boolean });
      expect(calls.length).toBe(ran);
      expect(reviewed.map((r) => r.cacheHit === true)).toEqual(cacheHits);
      expect(provider.requests.length).toBe(requests);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
