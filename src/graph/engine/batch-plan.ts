import { deepFreeze } from "../../core/freeze.ts";
import { check, type Verdict } from "../../gateway/gateway.ts";
import { concurrencyOf, type Reversibility } from "../../tools/contracts.ts";
import { defaultRegistry, type ToolRegistry } from "../../tools/registry.ts";
import type { ModelToolProposal } from "../nodes.ts";
import { declaredConstraints } from "./dispatch.ts";
import type { RunContext } from "./run-context.ts";

export interface BatchPlanEntry {
  index: number;
  tool: string;
  verdict: Verdict;
  serial: boolean;
  landedBefore: string[];
}

export function isSerialTool(registry: ToolRegistry, toolName: string): boolean {
  const def = registry.tools.get(toolName);
  return !def || concurrencyOf(def) === "serial";
}

export function checkProposal(rc: RunContext, tool: string, frozenArgs: unknown, nodeReversibility?: Reversibility): Verdict {
  return check(tool, frozenArgs, {
    registry: rc.opts.registry ?? defaultRegistry(),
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
    readSet: rc.readSet,
    ...(rc.opts.projectGrants ? { projectGrants: rc.opts.projectGrants } : {}),
  });
}

export function planBatch(
  rc: RunContext,
  proposals: readonly ModelToolProposal[],
  nodeReversibility?: Reversibility,
): BatchPlanEntry[] {
  const registry = rc.opts.registry ?? defaultRegistry();
  const entries: BatchPlanEntry[] = [];
  const landed: string[] = [];
  for (let i = 0; i < proposals.length; i++) {
    const prop = proposals[i];
    if (!prop || typeof prop.tool !== "string" || typeof prop.args !== "object" || prop.args === null) {
      entries.push({ index: i, tool: String(prop?.tool ?? "unknown"), verdict: { verdict: "deny", reason: "malformed proposal" }, serial: false, landedBefore: [...landed] });
      continue;
    }
    const frozenArgs = deepFreeze(structuredClone(prop.args));
    const verdict = checkProposal(rc, prop.tool, frozenArgs, nodeReversibility);
    const serial = isSerialTool(registry, prop.tool) || verdict.classification?.readOnly === false;
    entries.push({ index: i, tool: prop.tool, verdict, serial, landedBefore: [...landed] });
    if (verdict.verdict !== "deny" && verdict.classification?.readOnly === false && typeof verdict.abs === "string") {
      landed.push(verdict.abs);
    }
  }
  return entries;
}
