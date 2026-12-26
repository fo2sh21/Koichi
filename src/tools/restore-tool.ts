import { CODE_GRAPH_TOOLS, dependentsTool } from "./code_graph.ts";
import { CONTEXT_TOOLS } from "./context.ts";
import type { ToolDef } from "./contracts.ts";
import { guideTool } from "./guide.ts";
import { HISTORY_TOOLS } from "./history.ts";
import { MCP_BRIDGE_TOOLS } from "./mcp-bridge.ts";
import { noteDecisionTool } from "./note-decision.ts";
import { defaultRegistry, getTool, type ToolRegistry } from "./registry.ts";
import { runScriptTool } from "./run_script.ts";
import { skillTool } from "./skill.ts";
import { TOOLSETS } from "./toolsets.ts";

// Built on first use: these modules and the restore code import each other.
let extras: ReadonlyMap<string, ToolDef> | undefined;

function extraBuiltins(): ReadonlyMap<string, ToolDef> {
  return (extras ??= new Map(
    [
      ...CODE_GRAPH_TOOLS,
      dependentsTool,
      ...CONTEXT_TOOLS,
      ...HISTORY_TOOLS,
      noteDecisionTool,
      runScriptTool,
      skillTool,
      guideTool,
      ...MCP_BRIDGE_TOOLS,
    ].map((t) => [t.name, t] as const),
  ));
}

export function findKnownBuiltin(
  name: string,
  toolsets: Readonly<Record<string, { readonly tools: readonly ToolDef[] }>> = TOOLSETS,
): ToolDef | undefined {
  const builtIn = defaultRegistry().tools.get(name) ?? extraBuiltins().get(name);
  if (builtIn) return builtIn;
  for (const set of Object.values(toolsets)) {
    const match = set.tools.find((t) => t.name === name);
    if (match) return match;
  }
  return undefined;
}

/** For reading logged calls only: also finds built-in tools this registry does not offer. Never use it to run a call. */
export function restoreTool(registry: ToolRegistry, name: string): ToolDef | undefined {
  return getTool(registry, name) ?? findKnownBuiltin(name);
}
