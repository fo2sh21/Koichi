import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import type { McpConfig } from "../src/mcp/types.ts";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { createToolCatalog, defaultCatalog } from "../src/tools/catalog.ts";
import { createRegistry, defaultRegistry } from "../src/tools/registry.ts";
import { requestToolTool } from "../src/tools/request_tool.ts";
import { todoTool } from "../src/tools/todo.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "mcp-request-tool-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

const profile = { ...OPENCODE_GO, passBack: "none" as const };

function loopWithEnvelope(allowedTools: string[]): GraphManifestSpec {
  return {
    id: "req-loop",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    planEnvelope: { allowedTools, maxEffectClass: "read", allowOutsideRoot: false },
    nodes: [
      { id: "loop-1", kind: "loop", declaredEffectClass: "read", maxIterations: 10, terminationCondition: { op: "eq", path: "done", value: true } },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
}

function toolOutputs(db: ReturnType<typeof openLog>, runId: string): unknown[] {
  return readRun(db, runId)
    .filter((e) => e.kind === "tool.result")
    .map((e) => (JSON.parse(e.payload) as { output: unknown }).output);
}

describe("request_tool and mcp_call through the real dispatch", () => {
  test("the known tool set lists the MCP bridge names it answers has for", () => {
    const catalog = defaultCatalog();
    const listed = [...catalog.knownTools];
    expect(catalog.knownTools.has("mcp_search")).toBe(true);
    expect(catalog.knownTools.has("mcp_call")).toBe(true);
    expect(listed).toContain("mcp_search");
    expect(listed).toContain("mcp_call");
  });

  test("with no servers, request_tool for mcp_search does not say it exists", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const registry = createRegistry([todoTool, requestToolTool]);
    const provider = createStubProvider((_req, turn) =>
      turn === 0
        ? stubTurn({ calls: [{ id: "r1", name: "request_tool", args: { capability: "mcp_search", reason: "need MCP search" } }] })
        : stubTurn({ text: "done" }),
    );
    try {
      const out = await runGraph(db, "req-no-servers", loopWithEnvelope(["request_tool"]), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        profile,
        registry,
      });
      expect(out.status).toBe("succeeded");
      const outputs = toolOutputs(db, "req-no-servers");
      expect(outputs).toHaveLength(1);
      expect(outputs[0]).toMatchObject({ available: false });
      expect((outputs[0] as { exists?: boolean }).exists).toBeUndefined();
      expect((outputs[0] as { message: string }).message).toContain("No tool provides this capability");
      expect((outputs[0] as { message: string }).message).not.toContain("mcp_search exists but is not allowed");
    } finally {
      db.close();
    }
  });

  test("mcp_call with tool mcp_call says it is a built-in tool", async () => {
    const { root, stateDir } = scratch();
    const db = openLog(":memory:");
    const item = outsideItem(
      "mcp-server",
      "docs",
      { command: process.execPath, args: ["-e", "process.exit(1)"] },
      { layer: "user", definedIn: "~/.koichi/config.json" },
    );
    const config: McpConfig = { servers: [{ item, purpose: "documentation" }], showInFull: [], errors: [] };
    const mcp = createMcpSet({
      config,
      stateDir,
      projectRoot: root,
      approvals: new OutsideApprovals(stateDir),
      launcher: new OutsideLauncher({ stateDir, approvals: new OutsideApprovals(stateDir) }),
      store: openDefinitionStore(stateDir),
      allowed: openAllowedTools(stateDir),
    });
    const catalog = createToolCatalog(defaultRegistry());
    const registry = catalog.withMcp(catalog.base, mcp);
    const provider = createStubProvider((_req, turn) =>
      turn === 0
        ? stubTurn({ calls: [{ id: "c1", name: "mcp_call", args: { tool: "mcp_call", arguments: {} } }] })
        : stubTurn({ text: "done" }),
    );
    try {
      const out = await runGraph(db, "mcp-call-builtin", loopWithEnvelope(["mcp_call"]), {
        mode: "build",
        projectRoot: root,
        stateDir,
        provider,
        profile,
        registry,
        mcp,
      });
      expect(out.status).toBe("succeeded");
      const outputs = toolOutputs(db, "mcp-call-builtin");
      expect(outputs).toHaveLength(1);
      expect(String(outputs[0])).toContain('"mcp_call" is a built-in tool');
    } finally {
      await mcp.close();
      db.close();
    }
  });
});
