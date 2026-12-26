import type { EffectClass } from "../tools/contracts.ts";
import { globToRegExp } from "../tools/search_common.ts";

export type RuleTarget = { rel?: string; harnessFile?: boolean; mcpTool?: boolean };

const STICKY_CLASSES = new Set<EffectClass>(["self_config", "persistent_effect"]);
const PATH_RULE_PREFIX = "self_config:";

function relKey(rel: string): string {
  return process.platform === "win32" ? rel.toLowerCase() : rel;
}

function pathRuleMatches(allow: readonly string[], rel: string): string | null {
  const target = relKey(rel);
  for (const entry of allow) {
    if (!entry.startsWith(PATH_RULE_PREFIX)) continue;
    const glob = relKey(entry.slice(PATH_RULE_PREFIX.length));
    if (glob.length > 0 && globToRegExp(glob).test(target)) return entry;
  }
  return null;
}

export function matchApprovalRule(
  allow: readonly string[] | undefined,
  tool: string,
  effectClass: EffectClass,
  inProjectRoot: boolean,
  target: RuleTarget = {},
): string | null {
  if (!allow || allow.length === 0) return null;
  if (inProjectRoot !== true) return null;
  if (STICKY_CLASSES.has(effectClass)) {
    if (target.harnessFile === true) return null;
    if (effectClass === "self_config" && target.rel !== undefined) {
      const byPath = pathRuleMatches(allow, target.rel);
      if (byPath) return byPath;
    }
    return allow.includes(effectClass) ? effectClass : null;
  }
  if (allow.includes(tool)) return tool;
  if (target.mcpTool === true) return null;
  if (allow.includes(effectClass)) return effectClass;
  return null;
}
