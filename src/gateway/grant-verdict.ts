import type { SqlDb as Database } from "../core/sqlite.ts";
import type { McpToolMark } from "../mcp/types.ts";
import type { Classification, EffectClass, Reversibility } from "../tools/contracts.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import { matchingGrant, matchingPolicyGrant } from "./grant-match.ts";
import type { PermissionVerdictInfo } from "./permissions/apply.ts";
import type { ProjectGrants } from "./policy.ts";
import type { Verdict } from "./chain-types.ts";

export interface GrantAllowInput {
  tool: string;
  args: unknown;
  registry: ToolRegistry;
  db?: Database;
  runId?: string;
  projectGrants?: ProjectGrants;
  commandWritesOutside: boolean;
  abs: string | undefined;
  inProjectRoot: boolean;
  matchedRootReal: string | undefined;
  effectiveEffectClass: EffectClass;
  reversibility: Reversibility;
  mcpMark?: McpToolMark;
  mcpAllowed?: (tool: string, defHash: string) => boolean;
}

export type GrantSource = { grantEventId: number } | { policyGrant: { sha256: string; index: number } };

export function grantSourceFor(input: GrantAllowInput, classification: Classification): GrantSource | undefined {
  if (input.mcpMark !== undefined && classification.grantKey !== `${input.tool}#${input.mcpMark.defHash}`) {
    return undefined;
  }
  const granted =
    input.db && input.runId
      ? matchingGrant(input.db, input.runId, input.registry, input.tool, input.args, classification)
      : undefined;
  if (granted) return { grantEventId: granted.eventId };
  if (input.mcpMark !== undefined) return undefined;
  // An approved policy file may cover outside-root file edits by tool name; a run grant may not.
  const index = input.projectGrants
    ? matchingPolicyGrant(input.projectGrants.grants, input.tool, input.args, { ...classification, outsideWrite: input.commandWritesOutside })
    : undefined;
  return index === undefined ? undefined : { policyGrant: { sha256: input.projectGrants!.sha256, index } };
}

export function mcpOneToolAllow(
  input: GrantAllowInput,
  autoApprovedBy: string | undefined,
  classification: Classification,
  reason: "read-tier" | "build-tier",
  permission?: PermissionVerdictInfo,
): Verdict | null {
  if (input.mcpMark === undefined) return null;
  const source = grantSourceFor(input, classification);
  if (source) {
    return {
      ...grantAllowVerdict(input, autoApprovedBy, source, classification, reason),
      ...(permission ? { permission } : {}),
    };
  }
  if (input.mcpAllowed?.(input.tool, input.mcpMark.defHash) === true) {
    return {
      verdict: "allow",
      reason,
      abs: input.abs,
      inProjectRoot: input.inProjectRoot,
      matchedRootReal: input.matchedRootReal,
      effectiveEffectClass: input.effectiveEffectClass,
      classification,
      reversibility: input.reversibility,
      autoApprovedBy: "mcp-allow",
      ...(permission ? { permission } : {}),
    };
  }
  return null;
}

export function grantAllowVerdict(
  input: GrantAllowInput,
  autoApprovedBy: string | undefined,
  source: GrantSource,
  classification: Classification,
  reason: "read-tier" | "build-tier",
): Verdict {
  return {
    verdict: "allow",
    reason,
    abs: input.abs,
    inProjectRoot: input.inProjectRoot,
    matchedRootReal: input.matchedRootReal,
    effectiveEffectClass: input.effectiveEffectClass,
    classification,
    reversibility: input.reversibility,
    ...(autoApprovedBy ? { autoApprovedBy } : {}),
    ...source,
  };
}
