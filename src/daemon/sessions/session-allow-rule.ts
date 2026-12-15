import { ALWAYS_ASK_EFFECT_CLASSES, type Classification } from "../../tools/contracts.ts";
import type { ToolRegistry } from "../../tools/registry.ts";

export function staticClass(registry: ToolRegistry, proposal: { tool: string; args: unknown }): Classification | undefined {
  try {
    return registry.tools.get(proposal.tool)?.classify?.(proposal.args, { projectRoot: "" });
  } catch {
    return undefined;
  }
}

export function alwaysAsks(registry: ToolRegistry, askScope: string | null | undefined, proposal: { tool: string; args: unknown }): boolean {
  if (askScope === "always_ask_class" || askScope === "irreversible" || askScope === "policy_file") return true;
  const cls = staticClass(registry, proposal);
  return cls !== undefined && ALWAYS_ASK_EFFECT_CLASSES.has(cls.effectClass);
}
