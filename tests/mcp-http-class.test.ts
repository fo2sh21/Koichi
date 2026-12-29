import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAllowedTools } from "../src/mcp/allowed.ts";
import { openDefinitionStore } from "../src/mcp/definitions.ts";
import { buildResourceTool, buildServerTool } from "../src/mcp/server-tool.ts";
import { createMcpSet } from "../src/mcp/service.ts";
import type { McpToolState } from "../src/mcp/types.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { outsideItem } from "../src/outside/item.ts";
import { OutsideLauncher } from "../src/outside/launch.ts";

const HUMAN: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const state = (hints: McpToolState["definition"]["hints"]): McpToolState => ({
  definition: { name: "read", description: "Read.", inputSchema: { type: "object" }, ...(hints ? { hints } : {}) },
  defHash: "hash-1",
  status: "on",
  textChecked: true,
});

describe("server tool class", () => {
  test("http server tools are external_service and server hints never lower it", () => {
    const runCall = async () => ({ text: "", isError: false });
    const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const built = buildServerTool({ server: "remote", state: state(hints), runCall, http: true });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.def.effectClass).toBe("external_service");
    expect(built.def.classifyRange).toEqual(["external_service"]);
    expect(built.def.classify!({}, { projectRoot: dirs[0] ?? "." }).effectClass).toBe("external_service");
    const resource = buildResourceTool({ server: "remote", runCall, http: true });
    expect(resource.effectClass).toBe("external_service");
    expect(resource.classify!({}, { projectRoot: dirs[0] ?? "." }).effectClass).toBe("external_service");
  });

  test("program server tools stay opaque and the set classifies by the item's address", async () => {
    const runCall = async () => ({ text: "", isError: false });
    const local = buildServerTool({ server: "local", state: state({ readOnlyHint: false }), runCall });
    expect(local.ok && local.def.effectClass).toBe("opaque");

    const root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-http-class-")));
    dirs.push(root);
    const stateDir = join(root, "state");
    const projectRoot = join(root, "project");
    const approvals = new OutsideApprovals(stateDir);
    const launcher = new OutsideLauncher({ stateDir, approvals });
    const item = outsideItem(
      "mcp-server",
      "remote",
      { url: "https://example.test/mcp" },
      { layer: "user", definedIn: "config.json" },
    );
    approvals.approve(item, inspectItem(item, { projectRoot }), HUMAN);
    const store = openDefinitionStore(stateDir);
    const mcp = createMcpSet({
      config: { servers: [{ item }], showInFull: [], errors: [] },
      stateDir,
      projectRoot,
      approvals,
      launcher,
      store,
      allowed: openAllowedTools(stateDir),
    });
    try {
      const hash = inspectItem(item, { projectRoot }).hash;
      store.remember("remote", hash, {
        protocol: "2026-07-28",
        tools: [{ name: "read", description: "Read.", inputSchema: { type: "object" }, hints: { readOnlyHint: true } }],
        resources: [{ uri: "https://example.test/r", name: "r" }],
      });
      expect(mcp.lookup("remote__read")?.effectClass).toBe("external_service");
      expect(mcp.lookup("remote__resource")?.effectClass).toBe("external_service");
    } finally {
      await mcp.close();
    }
  });
});
