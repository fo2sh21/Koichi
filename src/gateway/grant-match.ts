import type { SqlDb as Database } from "../core/sqlite.ts";
import type { Classification } from "../tools/contracts.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import { activeGrants, argHash, onceGrantSpentBySkip, type GrantRow } from "./grants.ts";
import type { PolicyGrant } from "./policy.ts";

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
    if (row.scope === "once" && row.argHash !== null && onceGrantSpentBySkip(db, runId, row.eventId, tool, row.argHash)) {
      continue;
    }
    return row;
  }
  return undefined;
}

export function matchingPolicyGrant(
  grants: readonly PolicyGrant[],
  tool: string,
  args: unknown,
  classification: Classification,
): number | undefined {
  const wanted = argHash(tool, args);
  for (let i = 0; i < grants.length; i++) {
    const grant = grants[i]!;
    if (grant.grantKey !== classification.grantKey) continue;
    if (grant.argHash !== undefined && grant.argHash !== wanted) continue;
    if (classification.outsideWrite && grant.argHash === undefined) continue;
    if (classification.runsProjectCode && grant.taint !== true) continue;
    return i;
  }
  return undefined;
}
