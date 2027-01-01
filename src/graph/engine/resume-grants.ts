import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { check, getPinnedConstraints, type ConstraintSpec, type Mode, type OutsideRootPolicy, type PlanEnvelope, type Verdict } from "../../gateway/gateway.ts";
import type { ProjectGrants } from "../../gateway/policy.ts";
import type { MergedPermissions } from "../../gateway/permissions/config.ts";
import { argHash, recordDenial, recordGrant, type GrantRecord } from "../../gateway/grants.ts";
import { activeRegistry } from "../../tools/toolsets.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import { argsForDeferredResumeCheck } from "../../tools/write_file.ts";
import type { PendingProposalState, ResolvedResumeOptions, ResumeGraphOptions } from "./types.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { ledgerBreach, type LedgerBreachContext } from "./ledger-gate.ts";

export interface PendingGrantContext {
  mode: Mode;
  projectRoot: string;
  outsideRootPolicy?: OutsideRootPolicy;
  registry: ToolRegistry;
  stateDir?: string;
  harnessRoot?: string;
  approvalsAllow?: readonly string[];
  planEnvelope?: PlanEnvelope;
  projectGrants?: ProjectGrants;
  permissions?: MergedPermissions;
  constraints?: readonly ConstraintSpec[];
  activeToolsets?: readonly string[];
  program?: string;
}

export function resumeGrantContext(db: Database, runId: string, opts: ResolvedResumeOptions, planEnvelope: PlanEnvelope, activeToolsets?: readonly string[]): PendingGrantContext {
  return {
    mode: opts.mode,
    projectRoot: opts.projectRoot,
    ...(opts.outsideRootPolicy ? { outsideRootPolicy: opts.outsideRootPolicy } : {}),
    registry: activeRegistry(opts.registry, activeToolsets),
    ...(opts.stateDir ? { stateDir: opts.stateDir } : {}),
    ...(opts.harnessRoot ? { harnessRoot: opts.harnessRoot } : {}),
    ...(opts.approvalsAllow ? { approvalsAllow: opts.approvalsAllow } : {}),
    ...(opts.projectGrants ? { projectGrants: opts.projectGrants } : {}),
    ...(opts.permissions ? { permissions: opts.permissions } : {}),
    planEnvelope,
    constraints: getPinnedConstraints(db, runId),
    ...(activeToolsets ? { activeToolsets } : {}),
    ...(opts.program !== undefined ? { program: opts.program } : {}),
  };
}

export function validateResumeGrantOptions(opts: ResumeGraphOptions): void {
  if (opts.denyAsk && opts.humanApprovalId !== undefined) {
    throw new Error("denyAsk cannot be combined with humanApprovalId: denying resumes without an approval");
  }
  if (opts.grantScope !== undefined && opts.grantScope !== "run") {
    throw new Error(`unsupported grantScope: ${String(opts.grantScope)}`);
  }
  if (opts.grantScope !== undefined && opts.humanApprovalId === undefined) {
    throw new Error("grantScope requires an approval: pass humanApprovalId to resume");
  }
}

function pendingCheckArgs(pending: PendingProposalState): unknown {
  if (pending.deferred && typeof pending.contentSha256 === "string") return argsForDeferredResumeCheck(pending.args);
  return pending.args;
}

function pendingCheck(db: Database, runId: string, pending: PendingProposalState, ctx: PendingGrantContext): { args: unknown; verdict: Verdict } {
  const registry = ctx.registry;
  const args = pendingCheckArgs(pending);
  const verdict = check(pending.tool, args, {
    registry,
    mode: ctx.mode,
    projectRoot: ctx.projectRoot,
    ...(ctx.outsideRootPolicy ? { outsideRootPolicy: ctx.outsideRootPolicy } : {}),
    db,
    runId,
    ...(ctx.planEnvelope ? { planEnvelope: ctx.planEnvelope } : {}),
    ...(ctx.constraints ? { constraints: ctx.constraints } : {}),
    ...(pending.nodeReversibility ? { nodeReversibility: pending.nodeReversibility } : {}),
    ...(ctx.stateDir ? { stateDir: ctx.stateDir } : {}),
    ...(ctx.harnessRoot ? { harnessRoot: ctx.harnessRoot } : {}),
    ...(ctx.approvalsAllow ? { approvalsAllow: ctx.approvalsAllow } : {}),
    ...(ctx.projectGrants ? { projectGrants: ctx.projectGrants } : {}),
    ...(ctx.permissions ? { permissions: ctx.permissions } : {}),
  });
  return { args, verdict };
}

export function pendingGrantKey(
  db: Database,
  runId: string,
  pending: PendingProposalState,
  ctx: PendingGrantContext,
): { grantKey: string; hash: string } {
  const { args, verdict } = pendingCheck(db, runId, pending, ctx);
  const grantKey = verdict.classification?.grantKey ?? pending.tool;
  return { grantKey, hash: argHash(pending.tool, args) };
}

export function denyPendingAsk(
  db: Database,
  runId: string,
  pending: PendingProposalState,
  ctx: PendingGrantContext,
  note?: string,
  human?: boolean,
  program?: string,
): void {
  const registry = ctx.registry;
  const { grantKey, hash } = pendingGrantKey(db, runId, pending, ctx);
  recordDenial(
    db,
    runId,
    {
      tool: pending.tool,
      grantKey,
      argHash: hash,
      registryVersion: registry.version,
      ...(note ? { note } : {}),
      ...(human !== undefined ? { human } : {}),
      ...(program !== undefined ? { program } : {}),
    },
    "user",
  );
  appendEvent(db, runId, "ask.resolved", { denied: true, ...(program !== undefined ? { program } : {}) }, { actor: "user" });
}

export function grantPendingRunScope(db: Database, runId: string, pending: PendingProposalState, ctx: PendingGrantContext): GrantRecord | null {
  const registry = ctx.registry;
  const { args, verdict } = pendingCheck(db, runId, pending, ctx);
  if (verdict.verdict === "deny" || verdict.classification?.outsideWrite === true) return null;
  const rc: LedgerBreachContext = {
    db,
    runId,
    opts: { projectRoot: ctx.projectRoot, registry },
    ...(ctx.activeToolsets ? { activeToolsets: ctx.activeToolsets } : {}),
  };
  if (ledgerBreach(rc, pending.tool, args) !== null) return null;
  const grantKey = verdict.classification?.grantKey ?? pending.tool;
  const grant: GrantRecord = {
    scope: "run",
    tool: pending.tool,
    grantKey,
    taint: false,
    registryVersion: registry.version,
    ...(ctx.program !== undefined ? { program: ctx.program } : {}),
  };
  recordGrant(db, runId, grant, "user");
  return grant;
}

export function grantForResume(db: Database, runId: string, pending: PendingProposalState, opts: ResolvedResumeOptions, planEnvelope: PlanEnvelope, activeToolsets?: readonly string[]): void {
  const grant = withLogWriteRetry("grant.recorded", () => grantPendingRunScope(db, runId, pending, resumeGrantContext(db, runId, opts, planEnvelope, activeToolsets)));
  if (grant === null) return;
  opts.onRunGrant?.(grant);
}
