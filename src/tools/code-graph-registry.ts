import type { EffectiveCodeGraph } from "../config/code-graph-config.ts";
import { CODE_GRAPH_TOOLS } from "./code_graph.ts";
import { readFileOutlineTool } from "./read-file-outline.ts";
import { createRegistry, defaultRegistry, type ToolRegistry } from "./registry.ts";

const built = new Map<string, ToolRegistry>();

export function codeGraphRegistry(cg: Pick<EffectiveCodeGraph, "enabled" | "outlineFirstRead"> | undefined): ToolRegistry {
  if (!cg?.enabled) return defaultRegistry();
  const key = cg.outlineFirstRead ? "outline" : "plain";
  let reg = built.get(key);
  if (!reg) {
    const base = [...defaultRegistry().tools.values()].map((d) => (d.name === "read_file" && cg.outlineFirstRead ? readFileOutlineTool : d));
    reg = createRegistry([...base, ...CODE_GRAPH_TOOLS]);
    built.set(key, reg);
  }
  return reg;
}

export function codeGraphExecOpts(cg: EffectiveCodeGraph | undefined): { codeGraph?: EffectiveCodeGraph; registry?: ToolRegistry } {
  return cg?.enabled ? { codeGraph: cg, registry: codeGraphRegistry(cg) } : {};
}
