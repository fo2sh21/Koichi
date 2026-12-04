import type { SqlDb as Database } from "./sqlite.ts";

export type CheckpointTrigger =
  | "PRE_TURN"
  | "PRE_EXEC"
  | "POST_EXEC"
  | "POST_VERIFIER"
  | "PRE_RESTORE"
  | "EXTERNAL_USER_EDIT"
  | "NAMED";

export function triggerForLabel(label: string): CheckpointTrigger {
  if (label === "PRE_TURN") return "PRE_TURN";
  if (label === "PRE_EXEC") return "PRE_EXEC";
  if (label === "POST_EXEC") return "POST_EXEC";
  if (label === "POST_VERIFIER") return "POST_VERIFIER";
  if (label === "EXTERNAL_USER_EDIT") return "EXTERNAL_USER_EDIT";
  if (label.startsWith("PRE_RESTORE_")) return "PRE_RESTORE";
  return "NAMED";
}

const CHECKPOINT_COLUMNS: readonly string[] = [
  "ALTER TABLE checkpoints ADD COLUMN tree_ref TEXT",
  "ALTER TABLE checkpoints ADD COLUMN parent_checkpoint_id INTEGER",
  "ALTER TABLE checkpoints ADD COLUMN branch_id TEXT",
  "ALTER TABLE checkpoints ADD COLUMN trigger TEXT",
  "ALTER TABLE checkpoints ADD COLUMN irreversible TEXT",
  "ALTER TABLE checkpoints ADD COLUMN verifier TEXT",
  "ALTER TABLE checkpoints ADD COLUMN skipped TEXT",
  "ALTER TABLE checkpoints ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE checkpoints ADD COLUMN expired_at TEXT",
  "ALTER TABLE checkpoints ADD COLUMN card TEXT",
];

export function ensureCheckpointColumns(db: Database): void {
  const cols = db.query("PRAGMA table_info(checkpoints)").all() as { name: string }[];
  const have = new Set(cols.map((c) => c.name));
  for (const ddl of CHECKPOINT_COLUMNS) {
    const name = ddl.split(" ")[5];
    if (!have.has(name)) {
      db.exec(ddl);
      have.add(name);
    }
  }
  db.exec(
    "UPDATE checkpoints SET trigger = CASE WHEN label = 'PRE_TURN' THEN 'PRE_TURN' WHEN label = 'PRE_EXEC' THEN 'PRE_EXEC' WHEN label = 'POST_EXEC' THEN 'POST_EXEC' WHEN label = 'POST_VERIFIER' THEN 'POST_VERIFIER' WHEN label = 'EXTERNAL_USER_EDIT' THEN 'EXTERNAL_USER_EDIT' WHEN substr(label, 1, 12) = 'PRE_RESTORE_' THEN 'PRE_RESTORE' ELSE 'NAMED' END WHERE trigger IS NULL",
  );
  db.exec("CREATE INDEX IF NOT EXISTS idx_checkpoints_run ON checkpoints(run_id, id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_checkpoints_tree ON checkpoints(tree_ref) WHERE tree_ref IS NOT NULL");
}
