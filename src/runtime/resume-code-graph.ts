import type { EffectiveCodeGraph } from "../config/code-graph-config.ts";
import type { SqlDb } from "../core/sqlite.ts";
import { readManifest } from "../core/state-dir.ts";
import { findLatestPlanStateRef } from "../graph/engine/resume.ts";
import type { PersistedGraphState } from "../graph/engine/types.ts";
import { codeGraphExecOpts } from "../tools/code-graph-registry.ts";
import { defaultRegistry } from "../tools/registry.ts";

export function resumeCodeGraphOpts(db: SqlDb, stateDir: string, runId: string, cg: EffectiveCodeGraph): ReturnType<typeof codeGraphExecOpts> {
  const want = codeGraphExecOpts(cg);
  if (!want.registry) return want;
  try {
    const ref = findLatestPlanStateRef(db, runId);
    const started = ref ? readManifest<PersistedGraphState>(stateDir, ref).registrySnapshot?.registryVersion : undefined;
    if (started === defaultRegistry().version) return {};
  } catch {
    return want;
  }
  return want;
}
