import type { SqlDb as Database } from "../core/sqlite.ts";
import type { Classification } from "../tools/contracts.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import { activeGrants, argHash, type GrantRow } from "./grants.ts";

export function matchingGrant(
  db: Database,
  runId: string,
  registry: ToolRegistry | undefined,
  tool: string,
  args: unknown,
  classification: Classification,
): GrantRow | undefined {
  const wanted = argHash(tool, args);
  for (const row of activeGrants(db, runId, (registry ?? defaultRegistry()).version)) {
    if (row.grantKey !== classification.grantKey) continue;
    if (row.argHash !== null && row.argHash !== wanted) continue;
    if (classification.outsideWrite && row.argHash === null) continue;
    if (classification.runsProjectCode && row.taint !== true) continue;
    return row;
  }
  return undefined;
}
