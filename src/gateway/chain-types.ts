import type { SqlDb as Database } from "../core/sqlite.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type { Classification, EffectClass, Reversibility } from "../tools/contracts.ts";
import type { ConstraintSpec } from "./constraints-check.ts";
import type { ProjectGrants } from "./policy.ts";

export type Mode = "plan" | "build";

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
  registry?: ToolRegistry;
  readSet?: Readonly<Record<string, string>>;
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
  askScope?: "outside_root" | "always_ask_class" | "irreversible" | "amendment";
  amendmentRequired?: boolean;
  autoApprovedBy?: string;
  grantEventId?: number;
  policyGrant?: { sha256: string; index: number };
  planCarve?: string;
  autoRoot?: string;
}
