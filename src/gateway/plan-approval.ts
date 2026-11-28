import type { SqlDb as Database } from "../core/sqlite.ts";

const memo = new WeakMap<object, Map<string, boolean>>();

export function planApprovedByHuman(db: Database, runId: string): boolean {
  let byRun = memo.get(db);
  if (!byRun) {
    byRun = new Map();
    memo.set(db, byRun);
  }
  const hit = byRun.get(runId);
  if (hit !== undefined) return hit;
  const row = db
    .query(
      "SELECT actor FROM events WHERE run_id = ? AND kind = 'run.status' AND json_extract(payload, '$.status') = 'approved' ORDER BY id DESC LIMIT 1",
    )
    .get(runId) as { actor: string } | null;
  const human = row?.actor === "user";
  if (row) byRun.set(runId, human);
  return human;
}
