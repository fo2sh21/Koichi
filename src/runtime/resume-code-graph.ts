import type { EffectiveCodeGraph } from "../config/code-graph-config.ts";
import type { SqlDb } from "../core/sqlite.ts";
import { readManifest } from "../core/state-dir.ts";
import { findLatestPlanStateRef } from "../graph/engine/resume.ts";
import type { PersistedGraphState } from "../graph/engine/types.ts";
import type { ToolCatalog } from "../tools/catalog.ts";
import { catalogExecOpts } from "../tools/code-graph-registry.ts";

export function resumeCodeGraphOpts(catalog: ToolCatalog, db: SqlDb, stateDir: string, runId: string, cg: EffectiveCodeGraph): Partial<ReturnType<typeof catalogExecOpts>> {
  const want = catalogExecOpts(catalog, cg);
  if (want.registry === catalog.base) return want;
  try {
    const ref = findLatestPlanStateRef(db, runId);
    const started = ref ? readManifest<PersistedGraphState>(stateDir, ref).registrySnapshot?.registryVersion : undefined;
    if (started === catalog.base.version) return { registry: catalog.base };
  } catch {
    return want;
  }
  return want;
}
