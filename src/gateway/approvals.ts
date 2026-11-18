import type { EffectClass } from "../tools/contracts.ts";

export function matchApprovalRule(
  allow: readonly string[] | undefined,
  tool: string,
  effectClass: EffectClass,
  inProjectRoot: boolean,
): string | null {
  if (!allow || allow.length === 0) return null;
  if (inProjectRoot !== true) return null;
  if (effectClass === "self_config" || effectClass === "persistent_effect") return null;
  if (allow.includes(tool)) return tool;
  if (allow.includes(effectClass)) return effectClass;
  return null;
}
