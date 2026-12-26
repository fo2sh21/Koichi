import { MCP_CALL_TOOL, MCP_SEARCH_TOOL, type McpCallContext, type McpSet } from "../../mcp/types.ts";
import type { ToolDef } from "../../tools/contracts.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import { makeMcpCheckFn, type McpCheckRunner } from "./mcp-check.ts";
import type { RunContext } from "./run-context.ts";

const hiddenCache = new WeakMap<McpSet, WeakMap<ToolRegistry, ToolRegistry>>();

/** Attaches `mcp.lookup` as `hidden` without changing `tools`, `byName`, `known`, or `version`. */
export function withMcpHidden(registry: ToolRegistry, mcp: McpSet | undefined): ToolRegistry {
  if (!mcp) return registry;
  let byReg = hiddenCache.get(mcp);
  if (!byReg) {
    byReg = new WeakMap();
    hiddenCache.set(mcp, byReg);
  }
  const cached = byReg.get(registry);
  if (cached) return cached;
  const prevHidden = registry.hidden;
  const next = Object.freeze({
    ...registry,
    hidden: (name: string) => prevHidden?.(name) ?? mcp.lookup(name),
  });
  byReg.set(registry, next);
  return next;
}

export function isMcpToolDef(def: ToolDef): boolean {
  return def.name === MCP_SEARCH_TOOL || def.name === MCP_CALL_TOOL || def.mcp !== undefined;
}

export function buildMcpToolContext(
  rc: RunContext,
  nodeId: string,
  def: ToolDef,
  signal: AbortSignal,
  runner?: McpCheckRunner,
): { mcp: McpSet; mcpCall: McpCallContext } | undefined {
  const mcp = rc.opts.mcp;
  if (!mcp || !isMcpToolDef(def)) return undefined;
  const check = makeMcpCheckFn(rc, nodeId, runner);
  const mcpCall: McpCallContext = {
    sessionId: rc.opts.sessionId ?? rc.runId,
    projectRoot: rc.opts.projectRoot,
    mayStart: rc.opts.mode !== "plan",
    acceptClean: rc.opts.smart === true || rc.desugared.tier === "auto",
    signal,
    ...(check ? { check } : {}),
  };
  return { mcp, mcpCall };
}

type McpAllowedSet = McpSet & {
  mcpAllowed?: (tool: string, defHash: string) => boolean;
};

export function mcpAllowedOf(mcp: McpSet | undefined): ((tool: string, defHash: string) => boolean) | undefined {
  if (!mcp) return undefined;
  const ext = mcp as McpAllowedSet;
  return typeof ext.mcpAllowed === "function" ? (tool, defHash) => ext.mcpAllowed!(tool, defHash) : undefined;
}
