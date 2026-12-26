import type { McpSet } from "../../mcp/types.ts";
import { defaultRegistry, type ToolRegistry } from "../../tools/registry.ts";
import { withMcpHidden } from "./mcp-registry.ts";

/** The one place a run falls back to the built-in registry: callers that pin nothing (tests, scripts) get the base set. */
export function withEntryRegistry<T extends { registry?: ToolRegistry; mcp?: McpSet }>(opts: T): T & { registry: ToolRegistry } {
  return { ...opts, registry: withMcpHidden(opts.registry ?? defaultRegistry(), opts.mcp) };
}
