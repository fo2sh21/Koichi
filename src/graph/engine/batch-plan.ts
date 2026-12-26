import { deepFreeze } from "../../core/freeze.ts";
import { check, type Verdict } from "../../gateway/gateway.ts";
import { concurrencyOf, type Reversibility } from "../../tools/contracts.ts";
import { getTool, type ToolRegistry } from "../../tools/registry.ts";
import type { ModelToolProposal } from "../nodes.ts";
import { declaredConstraints } from "./dispatch.ts";
import { isMcpToolDef, mcpAllowedOf } from "./mcp-registry.ts";
import { rcRegistry, type RunContext } from "./run-context.ts";
import { planApprovedByHuman } from "../../gateway/plan-approval.ts";
import { ledgerBlockReason, ledgerBreach } from "./ledger-gate.ts";

export interface BatchPlanEntry {
  index: number;
  tool: string;
  verdict: Verdict;
  serial: boolean;
}

export function isSerialTool(registry: ToolRegistry, toolName: string): boolean {
  const def = getTool(registry, toolName);
  return !def || isMcpToolDef(def) || concurrencyOf(def) === "serial";
}

export function checkProposal(rc: RunContext, tool: string, frozenArgs: unknown, nodeReversibility?: Reversibility): Verdict {
  const mcpAllowed = mcpAllowedOf(rc.opts.mcp);
  const verdict = check(tool, frozenArgs, {
    registry: rcRegistry(rc),
    mode: rc.opts.mode,
    projectRoot: rc.opts.projectRoot,
    outsideRootPolicy: rc.opts.outsideRootPolicy,
    db: rc.db,
    runId: rc.runId,
    planEnvelope: rc.currentEnvelope,
    constraints: declaredConstraints(rc),
    nodeReversibility,
    stateDir: rc.opts.stateDir,
    harnessRoot: rc.opts.harnessRoot,
    approvalsAllow: rc.opts.approvalsAllow,
    autoTier: rc.desugared.tier === "auto",
    readSet: rc.readSet,
    ...(rc.opts.projectGrants ? { projectGrants: rc.opts.projectGrants } : {}),
    ...(rc.opts.permissions ? { permissions: rc.opts.permissions } : {}),
    ...(rc.opts.skills
      ? {
          refusedSkillFile: (abs: string) => rc.opts.skills!.refusedFile(abs),
          allowedSkillRoots: rc.opts.skills.allowedSkillRoots(),
        }
      : {}),
    ...(rc.opts.smart === true ? { smart: true as const } : {}),
    ...(rc.opts.envelopeDefersToTable === true ? { envelopeDefersToTable: true as const } : {}),
    ...(mcpAllowed ? { mcpAllowed } : {}),
    planHumanApproved: planApprovedByHuman(rc.db, rc.runId),
  });
  if (verdict.verdict !== "deny") {
    const hit = ledgerBreach(rc, tool, frozenArgs);
    if (hit !== null) return { verdict: "deny", reason: ledgerBlockReason(hit.entry, hit.detail) };
  }
  return verdict;
}

export function planBatch(
  rc: RunContext,
  proposals: readonly ModelToolProposal[],
  nodeReversibility?: Reversibility,
): BatchPlanEntry[] {
  const registry = rcRegistry(rc);
  const entries: BatchPlanEntry[] = [];
  for (let i = 0; i < proposals.length; i++) {
    const prop = proposals[i];
    if (!prop || typeof prop.tool !== "string" || typeof prop.args !== "object" || prop.args === null) {
      entries.push({ index: i, tool: String(prop?.tool ?? "unknown"), verdict: { verdict: "deny", reason: "malformed proposal" }, serial: false });
      continue;
    }
    const frozenArgs = deepFreeze(structuredClone(prop.args));
    const verdict = checkProposal(rc, prop.tool, frozenArgs, nodeReversibility);
    const serial = isSerialTool(registry, prop.tool) || verdict.classification?.readOnly === false;
    entries.push({ index: i, tool: prop.tool, verdict, serial });
  }
  return entries;
}
