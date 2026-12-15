import type { EffectiveCodeGraph } from "../config/code-graph-config.ts";
import { defaultCatalog, type CodeGraphShape, type ToolCatalog } from "./catalog.ts";
import type { ToolRegistry } from "./registry.ts";

export function catalogExecOpts(catalog: ToolCatalog, cg: EffectiveCodeGraph | undefined): { codeGraph?: EffectiveCodeGraph; registry: ToolRegistry } {
  return cg?.enabled ? { codeGraph: cg, registry: catalog.forCodeGraph(cg) } : { registry: catalog.base };
}

// Test-only shorthands over the default catalog.
export function codeGraphRegistry(cg: CodeGraphShape | undefined): ToolRegistry {
  return defaultCatalog().forCodeGraph(cg);
}

export function codeGraphExecOpts(cg: EffectiveCodeGraph | undefined): { codeGraph?: EffectiveCodeGraph; registry?: ToolRegistry } {
  return cg?.enabled ? { codeGraph: cg, registry: defaultCatalog().forCodeGraph(cg) } : {};
}
