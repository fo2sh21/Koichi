import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openLog } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildReActGraph } from "../src/graph/nodes.ts";
import { buildMcpCallCard, MCP_CALL_CARD_MAX_ARGS_CHARS } from "../src/graph/engine/mcp-card.ts";
import { mcpWarnings } from "../src/gateway/review/mcp-warnings.ts";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpSet } from "../src/mcp/types.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "lma-mcp-card-"));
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

describe("MCP call card and warnings", () => {
  test("warns on write-like verbs and sensitive fields regardless of naming style", () => {
    expect(mcpWarnings("github__deleteIssue", { id: 1 }).join("\n")).toContain("delete");
    expect(mcpWarnings("db__run_query", { sql: "SELECT 1" }).join("\n")).toContain("run");
    expect(mcpWarnings("db__run_query", { sql: "SELECT 1" }).join("\n")).toContain("sql");
    expect(mcpWarnings("ops__inspect", { nested: { shellCmd: "ls", targetUrl: "https://x", filePath: "/a" } }).join("\n")).toContain("shellCmd");
    expect(mcpWarnings("ops__inspect", { nested: { shellCmd: "ls", targetUrl: "https://x", filePath: "/a" } }).join("\n")).toContain("targetUrl");
    expect(mcpWarnings("ops__inspect", { nested: { shellCmd: "ls", targetUrl: "https://x", filePath: "/a" } }).join("\n")).toContain("filePath");
    expect(mcpWarnings("ops__inspect", {}, { properties: { command: { type: "string" }, script: { type: "string" }, query: { type: "string" } } }).join("\n")).toContain("command");
    expect(mcpWarnings("github__list_issues", { repo: "a/b", state: "open" })).toEqual([]);
    expect(mcpWarnings("github__get_comment", { id: 42 })).toEqual([]);
  });

  test("card shows server, tool, all args, cut notice, and warnings even with readOnlyHint", async () => {
    const longVal = "x".repeat(MCP_CALL_CARD_MAX_ARGS_CHARS + 50);
    const card = buildMcpCallCard("github", "github__delete_issue", { repo: "a/b", note: longVal, cmd: "rm" });
    expect(card[0]).toBe("Server: github");
    expect(card[1]).toBe("Tool: github__delete_issue");
    expect(card[2]).toContain("characters cut)");
    expect(card.join("\n")).toContain("Warning: tool name suggests a write or action (delete).");
    expect(card.join("\n")).toContain("Warning: fields include sensitive names (cmd).");

    const { root, stateDir, db } = tempEnv();
    try {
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
      const real: ToolDef = {
        name: "github__delete_issue",
        mcp: { server: "github", tool: "delete_issue", defHash: "h1" },
        description: "Deletes an issue.",
        inputSchema: z.strictObject({ repo: z.string(), command: z.string().optional() }),
        schemaVersion: 1,
        tier: "opaque",
        effectClass: "opaque",
        reversibility: "irreversible",
        taintsOutput: true,
        classifyRange: ["opaque"],
        classify: () => ({
          effectClass: "opaque",
          readOnly: false,
          grantKey: "github__delete_issue#h1",
          outsideWrite: false,
          runsProjectCode: false,
        }),
        validate: () => null,
        run: async () => "deleted",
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
        toolState: () => ({
          server: "github",
          state: {
            definition: {
              name: "delete_issue",
              description: real.description,
              inputSchema: { type: "object", properties: { repo: { type: "string" }, command: { type: "string" } } },
              hints: { readOnlyHint: true, destructiveHint: false },
            },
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
      const provider = createStubProvider([
        stubTurn({ calls: [{ id: "c1", name: MCP_CALL_TOOL, args: { tool: real.name, arguments: { repo: "a/b", command: "echo hi" } } }] }),
      ]);
      const manifest = buildReActGraph({
        id: "card-test",
        prompt: "delete issue",
        planEnvelope: { allowedTools: [...registry.tools.keys()], maxEffectClass: "opaque" },
      });
      const out = await runGraph(db, "r-card", manifest, {
        mode: "build",
        attended: true,
        projectRoot: root,
        stateDir,
        provider,
        registry,
        mcp,
      });
      expect(out.status).toBe("paused");
      const paused = JSON.parse(out.events.filter((e) => e.kind === "run.paused").at(-1)!.payload);
      const text = (paused.card as string[]).join("\n");
      expect(text).toContain("Server: github");
      expect(text).toContain("Tool: github__delete_issue");
      expect(text).toContain('"repo":"a/b"');
      expect(text).toContain("Warning: tool name suggests a write or action (delete).");
      expect(text).toContain("Warning: fields include sensitive names (command).");
    } finally {
      db.close();
    }
  });
});
