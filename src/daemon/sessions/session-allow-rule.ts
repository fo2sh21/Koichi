import { ALWAYS_ASK_EFFECT_CLASSES, type Classification } from "../../tools/contracts.ts";
import { defaultRegistry } from "../../tools/registry.ts";

export function staticClass(proposal: { tool: string; args: unknown }): Classification | undefined {
  try {
    return defaultRegistry().tools.get(proposal.tool)?.classify?.(proposal.args, { projectRoot: "" });
  } catch {
    return undefined;
  }
}

export function alwaysAsks(askScope: string | null | undefined, proposal: { tool: string; args: unknown }): boolean {
  if (askScope === "always_ask_class" || askScope === "irreversible" || askScope === "policy_file") return true;
  const cls = staticClass(proposal);
  return cls !== undefined && ALWAYS_ASK_EFFECT_CLASSES.has(cls.effectClass);
}
