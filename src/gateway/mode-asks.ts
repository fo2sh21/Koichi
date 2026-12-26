import { ALWAYS_ASK_EFFECT_CLASSES, type Classification, type ToolDef } from "../tools/contracts.ts";
import { finalClassification } from "./classify.ts";
import type { Verdict } from "./chain-types.ts";
import { grantAllowVerdict, grantSourceFor, mcpOneToolAllow, type GrantAllowInput } from "./grant-verdict.ts";

export const ALLOW_ALL = "allow-all";
export const AUTO_TIER = "auto-tier";

export type AskBranchResult = { verdict: Verdict } | { pass: true; autoApprovedBy: string | undefined };

export interface ModeAskInput {
  def: ToolDef;
  tool: string;
  grantInput: GrantAllowInput;
  allowAll: boolean;
  autoAllow: boolean;
  alwaysAllow: boolean;
  allowOutsideReads: boolean;
  approvalRule: string | null;
  humanApprovalId: string | undefined;
  autoApprovedBy: string | undefined;
  inProjectRoot: boolean;
  planCarve: string | undefined;
  baseClassification: Classification | undefined;
  matchedRootReal: string | undefined;
  autoRoot: string | undefined;
}

export function checkAlwaysAsk(input: ModeAskInput): AskBranchResult | null {
  const cls = (): Classification =>
    finalClassification(input.def, input.baseClassification, input.grantInput.effectiveEffectClass, input.inProjectRoot);
  const webGet = input.grantInput.effectiveEffectClass === "network_call" && input.baseClassification?.readOnly === true;
  if (!ALWAYS_ASK_EFFECT_CLASSES.has(input.grantInput.effectiveEffectClass) || webGet) return null;
  if (!input.humanApprovalId) {
    if (input.allowAll || input.autoAllow) {
      return { pass: true, autoApprovedBy: input.allowAll ? ALLOW_ALL : AUTO_TIER };
    }
    if (input.approvalRule === null) {
      const classification = cls();
      return {
        verdict: {
          verdict: "ask",
          reason: `effect class '${input.grantInput.effectiveEffectClass}' always requires explicit human approval`,
          abs: input.grantInput.abs,
          inProjectRoot: input.inProjectRoot,
          matchedRootReal: input.matchedRootReal,
          effectiveEffectClass: input.grantInput.effectiveEffectClass,
          classification,
          reversibility: input.grantInput.reversibility,
          askScope: "always_ask_class",
          ...(input.autoRoot ? { autoRoot: input.autoRoot } : {}),
        },
      };
    }
    return { pass: true, autoApprovedBy: input.approvalRule };
  }
  return null;
}

export function checkIrreversible(input: ModeAskInput): AskBranchResult | null {
  if (input.grantInput.reversibility !== "irreversible" || input.def.tier === "read") return null;
  if ((input.allowAll || input.autoAllow) && !input.humanApprovalId) {
    return { pass: true, autoApprovedBy: input.allowAll ? ALLOW_ALL : AUTO_TIER };
  }
  if (input.def.mcp !== undefined && input.approvalRule === input.tool && !input.humanApprovalId) {
    return { pass: true, autoApprovedBy: input.approvalRule };
  }
  if (!input.humanApprovalId) {
    const classification = finalClassification(
      input.def,
      input.baseClassification,
      input.grantInput.effectiveEffectClass,
      input.inProjectRoot,
    );
    return {
      verdict: {
        verdict: "ask",
        reason: `irreversible tool '${input.tool}' requires explicit human approval`,
        abs: input.grantInput.abs,
        inProjectRoot: input.inProjectRoot,
        matchedRootReal: input.matchedRootReal,
        effectiveEffectClass: input.grantInput.effectiveEffectClass,
        classification,
        reversibility: input.grantInput.reversibility,
        askScope: "irreversible",
        ...(input.autoRoot ? { autoRoot: input.autoRoot } : {}),
      },
    };
  }
  return null;
}

export function runModeAsks(input: ModeAskInput): AskBranchResult | null {
  if (input.def.mcp !== undefined && !input.humanApprovalId) {
    const cls = finalClassification(
      input.def,
      input.baseClassification,
      input.grantInput.effectiveEffectClass,
      input.inProjectRoot,
    );
    if (input.inProjectRoot && !cls.outsideWrite) {
      const allowed = mcpOneToolAllow(
        input.grantInput,
        input.autoApprovedBy,
        cls,
        input.def.tier === "read" ? "read-tier" : "build-tier",
      );
      if (allowed) return { verdict: allowed };
    }
  }
  let autoApprovedBy = input.autoApprovedBy;
  const always = checkAlwaysAsk({ ...input, autoApprovedBy });
  if (always) {
    if ("verdict" in always) return always;
    autoApprovedBy = always.autoApprovedBy;
  }
  const irrevers = checkIrreversible({ ...input, autoApprovedBy });
  if (irrevers) {
    if ("verdict" in irrevers) return irrevers;
    autoApprovedBy = irrevers.autoApprovedBy;
  }
  const outside = checkOutsideRoot({ ...input, autoApprovedBy });
  if (outside) {
    if ("verdict" in outside) return outside;
    autoApprovedBy = outside.autoApprovedBy;
  }
  if (always || irrevers || outside) return { pass: true, autoApprovedBy };
  return null;
}

export function checkOutsideRoot(input: ModeAskInput): AskBranchResult | null {
  const cls = (): Classification =>
    finalClassification(input.def, input.baseClassification, input.grantInput.effectiveEffectClass, input.inProjectRoot);
  const outsideReason = (classification: Classification): string => {
    const abs = input.grantInput.abs;
    const where =
      !input.inProjectRoot && typeof abs === "string" && abs.length > 0
        ? `${abs} is outside the project root`
        : "write target is outside the project root";
    if (classification.outsideUnclear === true) return "outside-root path requires approval: the command names a path outside the project root and may write it";
    const readOnly = input.baseClassification?.readOnly === true || classification.readOnly;
    return readOnly ? `outside-root read requires approval: ${where}` : `outside-root write requires approval: ${where}`;
  };
  const askBase = (reason: string, classification: Classification): Verdict => ({
    verdict: "ask",
    reason,
    abs: input.grantInput.abs,
    inProjectRoot: input.inProjectRoot,
    matchedRootReal: input.matchedRootReal,
    effectiveEffectClass: input.grantInput.effectiveEffectClass,
    classification,
    reversibility: input.grantInput.reversibility,
    askScope: "outside_root",
    ...(input.autoRoot ? { autoRoot: input.autoRoot } : {}),
  });
  if (!input.inProjectRoot && !input.planCarve) {
    if (input.def.tier === "read") {
      if (!input.allowOutsideReads && !input.alwaysAllow && !input.autoAllow && !input.humanApprovalId) {
        const classification = cls();
        const source = grantSourceFor(input.grantInput, classification);
        if (source) {
          return {
            verdict: grantAllowVerdict(input.grantInput, input.autoApprovedBy, source, classification, "read-tier"),
          };
        }
        return { verdict: askBase("outside-root read requires approval", classification) };
      }
      if (input.autoAllow && !input.humanApprovalId) {
        return { pass: true, autoApprovedBy: input.allowAll ? ALLOW_ALL : AUTO_TIER };
      }
    } else {
      if (!input.alwaysAllow && !input.autoAllow && !input.humanApprovalId) {
        const classification = cls();
        const source = grantSourceFor(input.grantInput, classification);
        if (source) {
          return {
            verdict: grantAllowVerdict(input.grantInput, input.autoApprovedBy, source, classification, "build-tier"),
          };
        }
        return { verdict: askBase(outsideReason(classification), classification) };
      }
      if (input.autoAllow && !input.humanApprovalId) {
        return { pass: true, autoApprovedBy: input.allowAll ? ALLOW_ALL : AUTO_TIER };
      }
    }
    return null;
  }
  if (input.inProjectRoot && !input.planCarve) {
    const writeClassification = cls();
    if (writeClassification.outsideWrite && !input.alwaysAllow && !input.autoAllow && !input.humanApprovalId) {
      const source = grantSourceFor(input.grantInput, writeClassification);
      if (source) {
        return {
          verdict: grantAllowVerdict(
            input.grantInput,
            input.autoApprovedBy,
            source,
            writeClassification,
            input.def.tier === "read" ? "read-tier" : "build-tier",
          ),
        };
      }
      return { verdict: askBase(outsideReason(writeClassification), writeClassification) };
    }
    if (writeClassification.outsideWrite && input.autoAllow && !input.humanApprovalId) {
      return { pass: true, autoApprovedBy: input.allowAll ? ALLOW_ALL : AUTO_TIER };
    }
  }
  return null;
}
