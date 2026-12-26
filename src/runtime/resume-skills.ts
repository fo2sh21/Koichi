import type { SqlDb } from "../core/sqlite.ts";
import { readManifest } from "../core/state-dir.ts";
import { findLatestPlanStateRef } from "../graph/engine/resume.ts";
import type { PersistedGraphState } from "../graph/engine/types.ts";
import type { SkillSet } from "../skills/skill-set.ts";
import type { ToolCatalog } from "../tools/catalog.ts";
import type { ToolRegistry } from "../tools/registry.ts";

export function resumeSkillRegistry(
  catalog: ToolCatalog,
  db: SqlDb,
  stateDir: string,
  runId: string,
  baseRegistry: ToolRegistry,
  skills: SkillSet | undefined,
): ToolRegistry {
  const wantEnabled = skills?.hasSkillTool() === true;
  const want = catalog.withSkill(baseRegistry, wantEnabled);
  const withSkill = catalog.withSkill(baseRegistry, true);
  if (withSkill === baseRegistry) return want;
  try {
    const ref = findLatestPlanStateRef(db, runId);
    const started = ref ? readManifest<PersistedGraphState>(stateDir, ref).registrySnapshot?.registryVersion : undefined;
    if (started === baseRegistry.version) return baseRegistry;
    if (started === withSkill.version) return withSkill;
  } catch {
    return want;
  }
  return want;
}
