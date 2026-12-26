import { ALWAYS_ASK_EFFECT_CLASSES, type Classification } from "../../tools/contracts.ts";
import { getTool, type ToolRegistry } from "../../tools/registry.ts";

export function staticClass(registry: ToolRegistry, proposal: { tool: string; args: unknown }): Classification | undefined {
  try {
    return getTool(registry, proposal.tool)?.classify?.(proposal.args, { projectRoot: "" });
  } catch {
    return undefined;
  }
}

// Repeating one exact call is narrower than a grant, so risky classes may be covered; irreversible and policy writes never are.
export function sessionRepeatRefused(
  registry: ToolRegistry,
  ask: { askScope: string | null | undefined; irreversible: boolean; outsideItem?: boolean },
  proposal: { tool: string; args: unknown },
): boolean {
  if (ask.outsideItem === true) return true;
  if (!alwaysAsks(registry, ask.askScope, proposal)) return false;
  return ask.irreversible || ask.askScope === "irreversible" || ask.askScope === "policy_file";
}

export function alwaysAsks(registry: ToolRegistry, askScope: string | null | undefined, proposal: { tool: string; args: unknown }): boolean {
  if (askScope === "always_ask_class" || askScope === "irreversible" || askScope === "policy_file") return true;
  if (!getTool(registry, proposal.tool)) return true;
  const cls = staticClass(registry, proposal);
  return cls !== undefined && ALWAYS_ASK_EFFECT_CLASSES.has(cls.effectClass);
}

// A server tool grant binds to its exact definition hash, so session_grant is safe; other always-ask tools and cards stay refused.
export function sessionGrantRefused(
  registry: ToolRegistry,
  ask: { askScope: string | null | undefined; outsideItem?: boolean; kind?: string },
  proposal: { tool: string; args: unknown },
): boolean {
  if (ask.outsideItem === true) return true;
  if (ask.askScope === "policy_file") return true;
  const def = getTool(registry, proposal.tool);
  if (def?.mcp !== undefined && (ask.kind === undefined || ask.kind === "tool")) return false;
  return alwaysAsks(registry, ask.askScope, proposal);
}
