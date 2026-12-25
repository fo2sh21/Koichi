PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  parent_run_id TEXT REFERENCES runs(id),
  fork_event_id INTEGER,
  tier TEXT NOT NULL DEFAULT 'direct' CHECK (tier IN ('direct', 'plan', 'auto')),
  profile TEXT NOT NULL DEFAULT 'coding' CHECK (profile IN ('coding', 'file-research', 'desktop', 'tester')),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'running', 'paused', 'succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted', 'done_unverified')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ended_at TEXT
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  parent_id INTEGER REFERENCES events(id),
  seq INTEGER NOT NULL,
  ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  actor TEXT NOT NULL CHECK (actor IN ('user', 'kernel', 'model', 'tool')),
  kind TEXT NOT NULL,
  payload_v INTEGER NOT NULL DEFAULT 1,
  payload TEXT NOT NULL DEFAULT '{}',
  tokens_in INTEGER,
  tokens_out INTEGER,
  cost_usd REAL,
  UNIQUE (run_id, seq)
);
DROP INDEX IF EXISTS idx_events_run_seq;
CREATE INDEX IF NOT EXISTS idx_events_run_kind_seq ON events(run_id, kind, seq);
CREATE INDEX IF NOT EXISTS idx_runs_open ON runs(id) WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted', 'done_unverified');

CREATE TABLE IF NOT EXISTS checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  label TEXT NOT NULL,
  event_id INTEGER NOT NULL REFERENCES events(id),
  reversible INTEGER NOT NULL DEFAULT 1,
  tree_ref TEXT,
  parent_checkpoint_id INTEGER,
  branch_id TEXT,
  trigger TEXT,
  irreversible TEXT,
  verifier TEXT,
  skipped TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  expired_at TEXT,
  card TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS budgets (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  max_steps INTEGER,
  max_tokens INTEGER,
  max_cost_usd REAL,
  steps_used INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  cost_used REAL NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_events_kind_id ON events(kind, id);

CREATE TABLE IF NOT EXISTS proj_policy (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  always_allow INTEGER NOT NULL,
  scope TEXT,
  event_id INTEGER NOT NULL REFERENCES events(id)
);

CREATE TABLE IF NOT EXISTS proj_constraints (
  run_id TEXT NOT NULL REFERENCES runs(id),
  constraint_id TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  event_id INTEGER NOT NULL REFERENCES events(id),
  first_seq INTEGER NOT NULL,
  PRIMARY KEY (run_id, constraint_id)
);

CREATE TABLE IF NOT EXISTS proj_touched (
  run_id TEXT NOT NULL REFERENCES runs(id),
  target_hash TEXT NOT NULL,
  event_id INTEGER NOT NULL REFERENCES events(id),
  seq INTEGER NOT NULL,
  PRIMARY KEY (run_id, target_hash, seq)
);

CREATE TABLE IF NOT EXISTS proj_rollbacks (
  run_id TEXT NOT NULL REFERENCES runs(id),
  after_seq INTEGER NOT NULL,
  up_to_seq INTEGER NOT NULL,
  preserved_seq INTEGER,
  PRIMARY KEY (run_id, up_to_seq)
);

CREATE TABLE IF NOT EXISTS proj_budget_window (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  base_steps INTEGER NOT NULL DEFAULT 0,
  base_tokens INTEGER NOT NULL DEFAULT 0,
  base_cost REAL NOT NULL DEFAULT 0,
  win_max_steps INTEGER,
  win_tokens_set INTEGER NOT NULL DEFAULT 0,
  win_max_tokens INTEGER,
  win_cost_set INTEGER NOT NULL DEFAULT 0,
  win_max_cost REAL,
  notify_only INTEGER,
  last_reset_seq INTEGER NOT NULL DEFAULT -1,
  watch_seq INTEGER NOT NULL DEFAULT -1,
  turns_since_watch INTEGER NOT NULL DEFAULT 0,
  win_steps_set INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS proj_transcript (
  run_id TEXT NOT NULL REFERENCES runs(id),
  seq INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  role TEXT NOT NULL,
  item_kind TEXT NOT NULL,
  source TEXT NOT NULL,
  tool_call_id TEXT,
  blob_ref TEXT NOT NULL,
  superseded_by INTEGER,
  PRIMARY KEY (run_id, seq, idx)
);

CREATE TABLE IF NOT EXISTS proj_grants (
  event_id INTEGER PRIMARY KEY REFERENCES events(id),
  run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL CHECK (kind IN ('grant', 'denial')),
  scope TEXT CHECK (scope IN ('once', 'run', 'project')),
  tool TEXT NOT NULL,
  grant_key TEXT NOT NULL,
  arg_hash TEXT,
  taint INTEGER NOT NULL DEFAULT 0,
  registry_version TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS proj_sessions (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  project_root TEXT NOT NULL,
  title TEXT,
  mode TEXT NOT NULL DEFAULT 'build',
  model TEXT,
  effort TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  deleted INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL DEFAULT 0,
  last_activity INTEGER NOT NULL DEFAULT 0,
  last_read INTEGER NOT NULL DEFAULT 0,
  last_turn_end INTEGER NOT NULL DEFAULT 0,
  compact_pending INTEGER NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS proj_session_runs (
  run_id TEXT NOT NULL REFERENCES runs(id),
  turn_run_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  PRIMARY KEY (run_id, turn_run_id)
);
CREATE INDEX IF NOT EXISTS idx_proj_session_runs_turn ON proj_session_runs(turn_run_id);

CREATE TABLE IF NOT EXISTS proj_search (
  session_id TEXT NOT NULL,
  event_id INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (run_id, seq, idx)
);

CREATE TRIGGER IF NOT EXISTS trg_events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only: write a new event instead');
END;

CREATE TABLE IF NOT EXISTS blob_store (
  hash TEXT PRIMARY KEY,
  bytes BLOB NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_blob_store_no_update BEFORE UPDATE ON blob_store
BEGIN
  SELECT RAISE(ABORT, 'blobs are content-addressed: never updated');
END;

CREATE TRIGGER IF NOT EXISTS trg_events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only: write a redaction event instead');
END;
