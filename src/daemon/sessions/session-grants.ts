import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { PlanEnvelope } from "../../gateway/chain-types.ts";

export function carriedEnvelope(db: Database, runId: string): PlanEnvelope | undefined {
  const row = db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'plan.amendment_approved' ORDER BY seq DESC LIMIT 1")
    .get(runId) as { payload: string } | null;
  if (!row) return undefined;
  try {
    const env = (JSON.parse(row.payload) as { updatedEnvelope?: PlanEnvelope }).updatedEnvelope;
    return env && Array.isArray(env.allowedTools) ? env : undefined;
  } catch {
    return undefined;
  }
}
