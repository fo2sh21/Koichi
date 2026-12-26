import type { SqlDb as Database } from "../core/sqlite.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { Classification, EffectClass, Reversibility } from "../tools/contracts.ts";
import type { ConstraintSpec } from "./constraints-check.ts";
import type { ProjectGrants } from "./policy.ts";
import type { OutsideItemRef } from "../graph/engine/outside-open-ask.ts";
import type { MergedPermissions, PermissionVerdictInfo } from "./permissions/index.ts";

export type Mode = "plan" | "build";

export type AskScope = "outside_root" | "always_ask_class" | "irreversible" | "amendment" | "policy_file";

export interface OutsideRootPolicy {
  allowedRoots: readonly string[];
  allowReads?: boolean;
  projectRoots?: readonly string[];
}

export interface PlanEnvelope {
  allowedTools: readonly string[];
  maxEffectClass: EffectClass;
  allowOutsideRoot?: boolean;
}

export interface CheckOptions {
  mode: Mode;
  projectRoot: string;
  alwaysAllow?: boolean;
  db?: Database;
  runId?: string;
  outsideRootPolicy?: OutsideRootPolicy;
  planEnvelope?: PlanEnvelope;
  constraints?: readonly ConstraintSpec[];
  approvalsAllow?: readonly string[];
  autoTier?: boolean;
  humanApprovalId?: string;
  amendmentApproved?: boolean;
  projectGrants?: ProjectGrants;
  nodeReversibility?: Reversibility;
  stateDir?: string;
  harnessRoot?: string;
  registry: ToolRegistry;
  readSet?: Readonly<Record<string, string>>;
  permissions?: MergedPermissions;
  smart?: boolean;
  envelopeDefersToTable?: boolean;
  planHumanApproved?: boolean;
  refusedSkillFile?: (abs: string) => string | null;
  allowedSkillRoots?: readonly string[];
  mcpAllowed?: (tool: string, defHash: string) => boolean;
}

export interface Verdict {
  verdict: "allow" | "deny" | "ask";
  reason: string;
  // Debug only: zod's text must never reach `reason`, which tests and logs pin.
  schemaDetail?: string;
  abs?: string;
  inProjectRoot?: boolean;
  matchedRootReal?: string;
  effectiveEffectClass?: EffectClass;
  classification?: Classification;
  reversibility?: Reversibility;
  permission?: PermissionVerdictInfo;
  askScope?: AskScope;
  amendmentRequired?: boolean;
  autoApprovedBy?: string;
  grantEventId?: number;
  policyGrant?: { sha256: string; index: number };
  planCarve?: string;
  autoRoot?: string;
  refusedBy?: "reviewer";
  reviewReason?: string;
  reviewerModel?: string;
  outsideItem?: OutsideItemRef;
  outsideItemCard?: readonly string[];
}
