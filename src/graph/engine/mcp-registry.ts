import type { McpSet } from "../../mcp/types.ts";
import type { ToolRegistry } from "../../tools/registry.ts";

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
