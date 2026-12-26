import type { ToolDef } from "./contracts.ts";
import { createRegistry, defaultRegistry, type ToolRegistry } from "./registry.ts";

export interface ToolsetSpec {
  readonly description: string;
  readonly tools: readonly ToolDef[];
}

export const TOOLSETS: Record<string, ToolsetSpec> = Object.freeze({
  "web-test": Object.freeze({
    description: "Browser and desktop testing tools (filled in M11).",
    tools: Object.freeze([]),
  }),
});

export function knownToolsets(): string[] {
  return Object.keys(TOOLSETS).sort();
}

export function effectiveRegistry(base: ToolRegistry, active: readonly string[]): ToolRegistry {
  if (active.length === 0) return base;
  const seen = new Set<string>();
  const defs: ToolDef[] = [];
  for (const def of base.tools.values()) {
    seen.add(def.name);
    defs.push(def);
  }
  for (const name of active) {
    const spec = TOOLSETS[name];
    if (!spec) continue;
    for (const def of spec.tools) {
      if (seen.has(def.name)) continue;
      seen.add(def.name);
      defs.push(def);
    }
  }
  const next = createRegistry(defs);
  if (!base.hidden && !base.known) return next;
  return Object.freeze({
    ...next,
    ...(base.hidden ? { hidden: base.hidden } : {}),
    ...(base.known ? { known: base.known } : {}),
  });
}

export function activeRegistry(base: ToolRegistry, active: readonly string[] | undefined): ToolRegistry {
  return effectiveRegistry(base, active ?? []);
}
