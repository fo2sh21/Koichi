import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../mcp/types.ts";
import { effectClassOf, type ToolDef } from "../tools/contracts.ts";
import type { ToolRegistry } from "../tools/registry.ts";

const NEVER = new Set(["run_script", "ask_user", "request_tool", "request_toolset", "todo", "run_cmd", "web_fetch", "gh", MCP_SEARCH_TOOL, MCP_CALL_TOOL]);

export const CODE_MODE_CAPS = Object.freeze({
  timeoutMs: 30_000,
  memoryBytes: 64 * 1024 * 1024,
  maxCalls: 200,
  outputChars: 16_000,
  workers: 2,
  codeChars: 20_000,
});

export function isScriptTool(def: ToolDef): boolean {
  if (def.added || def.mcp !== undefined || NEVER.has(def.name)) return false;
  if (def.tier !== "read" || effectClassOf(def) !== "read") return false;
  if (def.classify || def.classifyRange) return false;
  return def.taintsOutput === undefined || def.taintsOutput === false;
}

export function scriptToolNames(registry: Pick<ToolRegistry, "tools">, allowed?: readonly string[]): string[] {
  const names: string[] = [];
  for (const def of registry.tools.values()) {
    if (!isScriptTool(def)) continue;
    if (allowed && !allowed.includes(def.name)) continue;
    names.push(def.name);
  }
  return names.sort();
}
