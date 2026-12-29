import { deepFreeze } from "../../core/freeze.ts";
import { editPolicyOf } from "../../providers/profiles.ts";
import { concurrencyOf, type Reversibility } from "../../tools/contracts.ts";
import { getTool } from "../../tools/registry.ts";
import type { ModelToolProposal } from "../nodes.ts";
import { checkProposal, type BatchPlanEntry } from "./batch-plan.ts";
import { isToolGuarded } from "./hook-guard.ts";
import { rcRegistry, type RunContext } from "./run-context.ts";

export interface PrefetchedRun {
  abs: string | undefined;
  promise: Promise<unknown>;
}

function isGroupMember(entry: BatchPlanEntry): boolean {
  return !entry.serial && entry.verdict.verdict === "allow";
}

export function prefetchableGroup(plan: readonly BatchPlanEntry[], start: number): number[] | null {
  if (!plan[start] || !isGroupMember(plan[start])) return null;
  if (start > 0 && isGroupMember(plan[start - 1]!)) return null;
  if (!plan[start + 1] || !isGroupMember(plan[start + 1]!)) return null;
  const out = [start];
  for (let i = start + 1; i < plan.length && isGroupMember(plan[i]!); i++) out.push(i);
  return out;
}

export function startGroupPrefetch(
  rc: RunContext,
  proposals: readonly ModelToolProposal[],
  indices: readonly number[],
  nodeReversibility?: Reversibility,
): Map<number, PrefetchedRun> {
  const registry = rcRegistry(rc);
  const editPolicy = rc.opts.profile ? editPolicyOf(rc.opts.profile) : undefined;
  const started = new Map<number, PrefetchedRun>();
  for (const i of indices) {
    const prop = proposals[i];
    if (!prop || typeof prop.tool !== "string" || typeof prop.args !== "object" || prop.args === null) continue;
    if (isToolGuarded(rc, prop.tool)) continue;
    const frozenArgs = deepFreeze(structuredClone(prop.args));
    const verdict = checkProposal(rc, prop.tool, frozenArgs, nodeReversibility);
    if (verdict.verdict !== "allow") continue;
    const def = getTool(registry, prop.tool);
    if (!def || concurrencyOf(def) !== "parallel") continue;
    if (verdict.classification?.readOnly === false) continue;
    const skills = rc.opts.skills;
    const promise = Promise.resolve().then(() =>
      def.run(frozenArgs, {
        projectRoot: rc.opts.projectRoot,
        abs: verdict.abs,
        allowedRoots: verdict.planCarve ? [verdict.planCarve] : (verdict.autoRoot ? [verdict.autoRoot] : rc.opts.outsideRootPolicy?.allowedRoots),
        stateDir: rc.opts.stateDir,
        harnessRoot: rc.opts.harnessRoot,
        allowedTools: rc.currentEnvelope.allowedTools,
        knownTools: [...registry.tools.keys()],
        ...(editPolicy !== undefined ? { editPolicy } : {}),
        ...(skills
          ? {
              refusedSkillFile: (abs: string) => skills.refusedFile(abs),
              ...(prop.tool === "read_file" ? { allowedSkillRoots: skills.allowedSkillRoots() } : {}),
            }
          : {}),
        ...(rc.opts.codeGraph?.enabled && rc.opts.codeGraph.seenReads !== false ? { seen: rc.seenReads } : {}),
      }),
    );
    promise.catch(() => {});
    started.set(i, { abs: verdict.abs, promise });
  }
  return started;
}
