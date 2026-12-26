import { MCP_CALL_TOOL } from "../mcp/types.ts";
import { EFFECT_CLASS_RANK, type Classification, type EffectClass, type Reversibility } from "../tools/contracts.ts";
import type { PlanEnvelope, Verdict } from "./chain-types.ts";

export function allowedToolsIncludes(allowedTools: readonly string[], tool: string, mcpTool: boolean): boolean {
  if (allowedTools.includes(tool)) return true;
  return mcpTool && allowedTools.includes(MCP_CALL_TOOL);
}

export interface EnvelopeInput {
  tool: string;
  mcpTool?: boolean;
  planEnvelope: PlanEnvelope;
  effectiveEffectClass: EffectClass;
  inProjectRoot: boolean;
  approvalRule: string | null;
  allowAll: boolean;
  autoAllow: boolean;
  humanApprovalId: string | undefined;
  amendmentApproved: boolean | undefined;
  abs: string | undefined;
  matchedRootReal: string | undefined;
  classification: Classification;
  reversibility: Reversibility;
}

export interface EnvelopeDecision {
  ask?: Verdict;
  autoApprovedBy?: string;
}

export function decidePlanEnvelope(input: EnvelopeInput, ALLOW_ALL: string, AUTO_TIER: string): EnvelopeDecision {
  const env = input.planEnvelope;
  const toolAllowed = allowedToolsIncludes(env.allowedTools, input.tool, input.mcpTool === true);
  const rankAllowed = EFFECT_CLASS_RANK[input.effectiveEffectClass] <= EFFECT_CLASS_RANK[env.maxEffectClass];
  const stickyBlocked =
    (input.effectiveEffectClass === "self_config" && env.maxEffectClass !== "self_config") ||
    (input.effectiveEffectClass === "persistent_effect" && env.maxEffectClass !== "persistent_effect");
  const rootAllowed = input.inProjectRoot || env.allowOutsideRoot === true;

  if (!toolAllowed || !rankAllowed || stickyBlocked || !rootAllowed) {
    if (!input.humanApprovalId && !input.amendmentApproved) {
      if (input.allowAll || input.autoAllow) {
        return { autoApprovedBy: input.allowAll ? ALLOW_ALL : AUTO_TIER };
      } else if (input.approvalRule === null) {
        return {
          ask: {
            verdict: "ask",
            reason: `proposal (${input.tool}, effect=${input.effectiveEffectClass}, inRoot=${input.inProjectRoot}) exceeds plan envelope`,
            abs: input.abs,
            inProjectRoot: input.inProjectRoot,
            matchedRootReal: input.matchedRootReal,
            effectiveEffectClass: input.effectiveEffectClass,
            classification: input.classification,
            reversibility: input.reversibility,
            askScope: "amendment",
            amendmentRequired: true,
          },
        };
      } else {
        return { autoApprovedBy: input.approvalRule };
      }
    }
  }
  return {};
}
