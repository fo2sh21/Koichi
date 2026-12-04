import type { SqlDb as Database } from "./sqlite.ts";
import { appendEvent, isSeqRolledBack, type LogEvent, type RollbackInterval } from "./event-log.ts";
import { readManifest, writeManifest } from "./state-dir.ts";
import { hashCanonicalPath } from "../tools/contracts.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import { check, type ConstraintSpec, type PlanEnvelope } from "../gateway/gateway.ts";

export interface NodeCompensateSpec {
  description: string;
  tool?: string;
  args?: Record<string, unknown>;
}

export type NodeCompensatorFn = (comp: NodeCompensateSpec, payload: unknown) => Promise<void> | void;

export interface CompensationContext {
  nodeCompensateMap: Map<string, NodeCompensateSpec>;
  initialConstraints?: readonly ConstraintSpec[];
  compPlanEnvelope?: PlanEnvelope;
  runTier: string;
}

export interface CompensableEvent {
  tool: string;
  nodeId: string | null;
  payload: unknown;
  seq: number;
}

export interface LoadCompensationContextOptions {
  stateDir?: string;
  constraints?: readonly ConstraintSpec[];
}

interface RawManifestNodeLike {
  id?: string;
  compensate?: NodeCompensateSpec;
  bodyNodes?: readonly RawManifestNodeLike[];
}

export function loadCompensationContext(
  db: Database,
  runId: string,
  events: readonly LogEvent[],
  intervals: readonly RollbackInterval[],
  opts: LoadCompensationContextOptions,
): CompensationContext {
  const nodeCompensateMap = new Map<string, NodeCompensateSpec>();
  const collectNodeCompensates = (nodes: readonly RawManifestNodeLike[] | undefined) => {
    if (!Array.isArray(nodes)) return;
    for (const n of nodes) {
      if (n.id && n.compensate) nodeCompensateMap.set(n.id, n.compensate);
      if (Array.isArray(n.bodyNodes)) collectNodeCompensates(n.bodyNodes);
    }
  };
  let initialConstraints: readonly ConstraintSpec[] | undefined = opts.constraints;
  let compPlanEnvelope: PlanEnvelope | undefined;
  const runRow = db.query("SELECT tier FROM runs WHERE id = ?").get(runId) as { tier: string } | null;
  const runTier = runRow?.tier ?? "direct";

  if (opts.stateDir) {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].kind === "plan.state" && events[i].actor === "kernel") {
        try {
          const ps = JSON.parse(events[i].payload) as { planRef?: string };
          if (typeof ps.planRef === "string") {
            const loaded = readManifest<{
              manifest?: { nodes?: readonly RawManifestNodeLike[]; constraints?: readonly ConstraintSpec[] };
              planEnvelope?: PlanEnvelope;
            }>(opts.stateDir, ps.planRef);
            collectNodeCompensates(loaded.manifest?.nodes);
            if (!initialConstraints && Array.isArray(loaded.manifest?.constraints)) {
              initialConstraints = loaded.manifest.constraints;
            }
            if (loaded.planEnvelope) compPlanEnvelope = loaded.planEnvelope;
            break;
          }
        } catch {}
      }
    }
    for (const e of events) {
      if (e.kind === "subgraph.emitted" && e.actor === "kernel" && !isSeqRolledBack(e.seq, intervals)) {
        try {
          const ps = JSON.parse(e.payload) as { manifestRef?: string };
          if (typeof ps.manifestRef === "string") {
            const subManifest = readManifest<{ nodes?: readonly RawManifestNodeLike[] }>(opts.stateDir, ps.manifestRef);
            collectNodeCompensates(subManifest.nodes);
          }
        } catch {}
      }
    }
  }

  return { nodeCompensateMap, initialConstraints, compPlanEnvelope, runTier };
}

export interface RunCompensationsOptions {
  projectRoot: string;
  allowedRoots?: readonly string[];
  stateDir?: string;
  harnessRoot?: string;
  humanApprovalId?: string;
  registry?: ToolRegistry;
  nodeCompensators?: ReadonlyMap<string, NodeCompensatorFn>;
}

export async function runCompensations(
  db: Database,
  runId: string,
  comps: readonly CompensableEvent[],
  ctx: CompensationContext,
  opts: RunCompensationsOptions,
  skipSeqs: ReadonlySet<number>,
  extraPayload: Record<string, unknown> = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const registry = opts.registry ?? defaultRegistry();
  for (let i = comps.length - 1; i >= 0; i--) {
    const comp = comps[i];
    if (skipSeqs.has(comp.seq)) continue;
    const def = registry.tools.get(comp.tool);
    const nodeComp = comp.nodeId ? ctx.nodeCompensateMap.get(comp.nodeId) : undefined;
    const customComp = comp.nodeId ? opts.nodeCompensators?.get(comp.nodeId) : undefined;
    try {
      let ranComp = false;
      let compMeta: Record<string, unknown> = {};
      if (def?.compensate) {
        await def.compensate.run(comp.payload, {
          projectRoot: opts.projectRoot,
          allowedRoots: opts.allowedRoots,
          stateDir: opts.stateDir,
          harnessRoot: opts.harnessRoot,
        });
        ranComp = true;
      }
      if (customComp && nodeComp) {
        await customComp(nodeComp, comp.payload);
        ranComp = true;
      } else if (nodeComp?.tool) {
        const compTool = registry.tools.get(nodeComp.tool);
        if (!compTool) {
          throw new Error(`node compensate tool '${nodeComp.tool}' is not registered`);
        }
        const compVerdict = check(nodeComp.tool, nodeComp.args ?? {}, {
          registry,
          mode: "build",
          projectRoot: opts.projectRoot,
          outsideRootPolicy: opts.allowedRoots
            ? { allowedRoots: opts.allowedRoots, allowReads: true }
            : undefined,
          db,
          runId,
          planEnvelope: ctx.compPlanEnvelope,
          constraints: ctx.initialConstraints,
          humanApprovalId: opts.humanApprovalId,
          stateDir: opts.stateDir,
          harnessRoot: opts.harnessRoot,
        });
        if (compVerdict.verdict === "deny") {
          throw new Error(`node compensate tool '${nodeComp.tool}' denied by gateway: ${compVerdict.reason}`);
        }
        if (
          ctx.runTier === "auto" &&
          (compVerdict.effectiveEffectClass === "self_config" ||
            compVerdict.effectiveEffectClass === "persistent_effect")
        ) {
          throw new Error(
            `auto tier forbids '${compVerdict.effectiveEffectClass}' in compensate tool '${nodeComp.tool}'`,
          );
        }
        if (compVerdict.verdict === "ask" && !opts.humanApprovalId) {
          throw new Error(
            `node compensate tool '${nodeComp.tool}' requires explicit humanApprovalId (${compVerdict.reason})`,
          );
        }
        await compTool.run(nodeComp.args ?? {}, {
          projectRoot: opts.projectRoot,
          abs: compVerdict.abs,
          allowedRoots: opts.allowedRoots,
          stateDir: opts.stateDir,
          harnessRoot: opts.harnessRoot,
        });
        compMeta = {
          compensationTool: nodeComp.tool,
          effectClass: compVerdict.effectiveEffectClass ?? compTool.effectClass ?? "file_write",
          absHash: compVerdict.abs ? hashCanonicalPath(compVerdict.abs) : null,
          targetManifestRef:
            compVerdict.abs && opts.stateDir ? writeManifest(opts.stateDir, { abs: compVerdict.abs }) : null,
          humanApprovalId: opts.humanApprovalId ?? null,
        };
        ranComp = true;
      }
      if (!ranComp) {
        throw new Error(
          `no executable compensator registered for compensable ${comp.tool}${comp.nodeId ? ` (node=${comp.nodeId})` : ""}`,
        );
      }
      appendEvent(
        db,
        runId,
        "compensation.succeeded",
        { tool: comp.tool, nodeId: comp.nodeId, targetSeq: comp.seq, ...compMeta, ...extraPayload },
        { actor: "kernel" },
      );
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      appendEvent(
        db,
        runId,
        "compensation.failed",
        { tool: comp.tool, nodeId: comp.nodeId, targetSeq: comp.seq, error: errMsg, ...extraPayload },
        { actor: "kernel" },
      );
      appendEvent(
        db,
        runId,
        "unconfirmed_effect",
        { tool: comp.tool, nodeId: comp.nodeId, targetSeq: comp.seq, reason: "compensation_failed", error: errMsg, ...extraPayload },
        { actor: "kernel" },
      );
      return { ok: false, reason: `compensation failed for ${comp.tool} (seq=${comp.seq}): ${errMsg}` };
    }
  }
  return { ok: true };
}
