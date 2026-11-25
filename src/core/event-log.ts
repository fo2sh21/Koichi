import { openDatabase, type SqlDb as Database } from "./sqlite.ts";
import { readFileSync, existsSync, readdirSync, lstatSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { applyProjections, backfillAllProjections, projectedBudgetWindow } from "./projections.ts";
import { scrubStringWithFlag } from "./scrub.ts";
import { isRunProcessLockAlive, isLockProcessRecordAlive, existingStateSubdir, initStateDir, type BootProcessIdentity } from "./state-dir.ts";

const SCHEMA_VERSION = 5;
const MAX_PAYLOAD_BYTES = 262144;
const SEQ_RETRIES = 8;

type Statement = ReturnType<Database["query"]>;
const stmtCache = new WeakMap<Database, Map<string, Statement>>();
const eventAppendListeners = new WeakMap<Database, Set<() => void>>();
const eventNotifyQueued = new WeakSet<Database>();

export function onEventsAppended(db: Database, listener: () => void): () => void {
  let set = eventAppendListeners.get(db);
  if (!set) {
    set = new Set();
    eventAppendListeners.set(db, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

function scheduleEventsAppended(db: Database): void {
  if (eventNotifyQueued.has(db)) return;
  eventNotifyQueued.add(db);
  queueMicrotask(() => {
    eventNotifyQueued.delete(db);
    const set = eventAppendListeners.get(db);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn();
      } catch {}
    }
  });
}

function q(db: Database, sql: string): Statement {
  let perDb = stmtCache.get(db);
  if (!perDb) {
    perDb = new Map();
    stmtCache.set(db, perDb);
  }
  let stmt = perDb.get(sql);
  if (!stmt) {
    stmt = db.query(sql);
    perDb.set(sql, stmt);
  }
  return stmt;
}

const SECRET_SUBSTRINGS = [
  "token",
  "api_key",
  "apikey",
  "secret",
  "password",
  "passwd",
  "authorization",
  "bearer",
  "private_key",
  "client_secret",
  "cookie",
  "credential",
  "access_token",
  "refresh_token",
];

const TELEMETRY_SAFE_KEYS: ReadonlySet<string> = new Set([
  "tokens",
  "tokensin",
  "tokensout",
  "tokensused",
  "tokensmax",
  "basetokens",
  "maxtokens",
  "windowmaxtokens",
  "tokens_in",
  "tokens_out",
  "tokens_used",
  "max_tokens",
  "window_max_tokens",
  "leasenonce",
  "holderid",
  "secretchecked",
  "processstarttoken",
  "supersededbynonce",
  "supersedednonces",
  "humanapprovalid",
]);

export type Actor = "user" | "kernel" | "model" | "tool";
export type Tier = "direct" | "plan" | "auto";
export type RunStatus =
  | "proposed"
  | "approved"
  | "running"
  | "paused"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "interrupted"
  | "done_unverified";

export interface LogEvent {
  id: number;
  run_id: string;
  parent_id: number | null;
  seq: number;
  ts: string;
  actor: Actor;
  kind: string;
  payload_v: number;
  payload: string;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
}

export interface StartRunOptions {
  tier?: Tier;
  profile?: string;
  parentRunId?: string;
  forkEventId?: number;
  maxSteps?: number;
  maxTokens?: number;
  maxCostUsd?: number;
}

export interface AppendOptions {
  parentId?: number | null;
  actor: Actor;
  payloadV?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number | null;
}

export interface BudgetStatus {
  stepsUsed: number;
  stepsMax: number | null;
  tokensUsed: number;
  tokensMax: number | null;
  costUsed: number;
  estimatedCostUsd: number;
  costMax: number | null;
  exceeded: boolean;
  reasons: string[];
}

export interface BudgetWindowState {
  stepsUsed: number;
  stepsMax: number | null;
  windowStepsUsed: number;
  windowStepsMax: number | null;
  tokensUsed: number;
  tokensMax: number | null;
  windowTokensUsed: number;
  windowTokensMax: number | null;
  costUsed: number;
  estimatedCostUsd: number;
  costMax: number | null;
  windowCostUsed: number;
  windowCostMax: number | null;
  notifyOnly: boolean;
  zeroCapBlocked: boolean;
  watchReached: boolean;
  watchAlreadyEmitted: boolean;
  wrapUpTurnUsed: boolean;
  shouldPause: boolean;
  exceeded: boolean;
  reasons: string[];
}

export interface RollbackInterval {
  afterSeq: number;
  upToSeq: number;
  preservedSeqs?: readonly number[];
}

export function getRollbackIntervals(events: readonly LogEvent[]): RollbackInterval[] {
  const intervals: RollbackInterval[] = [];
  for (const e of events) {
    if (e.kind === "rollback.completed" && e.actor === "kernel") {
      try {
        const p = JSON.parse(e.payload) as { rolledBackAfterSeq?: number; preRestoreEventSeq?: number };
        if (typeof p.rolledBackAfterSeq === "number") {
          intervals.push({
            afterSeq: p.rolledBackAfterSeq,
            upToSeq: e.seq,
            ...(typeof p.preRestoreEventSeq === "number" ? { preservedSeqs: [p.preRestoreEventSeq] } : {}),
          });
        }
      } catch {}
    }
  }
  return intervals;
}

export function isSeqRolledBack(seq: number, intervals: readonly RollbackInterval[]): boolean {
  for (const iv of intervals) {
    if (seq > iv.afterSeq && seq < iv.upToSeq) {
      if (iv.preservedSeqs && iv.preservedSeqs.includes(seq)) continue;
      return true;
    }
  }
  return false;
}

export function openLog(path: string): Database {
  if (existsSync(path)) {
    const probe = openDatabase(path, { readonly: true });
    try {
      probe.exec("PRAGMA busy_timeout = 5000");
      const table = probe
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_version'")
        .get();
      if (table) {
        const row = probe.query("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1").get() as {
          version: number;
        } | null;
        if (!row || typeof row.version !== "number") {
          throw new Error("schema_version table is empty or corrupt: refusing to open");
        }
        if (row.version > SCHEMA_VERSION) {
          throw new Error(`db schema v${row.version} is newer than code v${SCHEMA_VERSION}: refuse, upgrade the code`);
        }
        if (row.version < 1) {
          throw new Error(`db schema v${row.version} is older than code v${SCHEMA_VERSION}: no migrator written yet`);
        }
      }
    } finally {
      probe.close();
    }
  }
  const db = openDatabase(path, { create: true });
  // busy_timeout must precede journal_mode = WAL so concurrent handle opens wait instead of throwing SQLITE_BUSY.
  db.exec("PRAGMA busy_timeout = 5000");
  // Switching journal mode can return SQLITE_BUSY without consulting the busy handler, so retry it within the same budget.
  for (const deadline = Date.now() + 5000; ; ) {
    try {
      db.exec("PRAGMA journal_mode = WAL");
      break;
    } catch (e) {
      if (Date.now() >= deadline || !/SQLITE_BUSY|database is locked/i.test(`${(e as { code?: string }).code} ${(e as Error).message}`)) {
        db.close();
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  db.exec("PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
  const schema = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "schema.sql"), "utf8");
  // Schema and its version row commit together, so a concurrent probe never sees the table without the row.
  let row: { version: number } | null;
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(schema);
    row = q(db, "SELECT version FROM schema_version ORDER BY version DESC LIMIT 1").get() as { version: number } | null;
    if (row && typeof row.version !== "number") throw new Error("schema_version row is corrupt: refusing to open");
    if (!row) q(db, "INSERT INTO schema_version (version) VALUES (?)").run(1);
    db.exec("COMMIT");
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    db.close();
    throw e;
  }
  if (!row || row.version < SCHEMA_VERSION) {
    try {
      migrate(db);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  return db;
}

// Must match budgets in schema.sql: a v1/v2 DB gets this shape by rebuild, a fresh DB from schema.sql.
const BUDGETS_V3 = `CREATE TABLE budgets_v3 (
  run_id TEXT PRIMARY KEY REFERENCES runs(id),
  max_steps INTEGER,
  max_tokens INTEGER,
  max_cost_usd REAL,
  steps_used INTEGER NOT NULL DEFAULT 0,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  cost_used REAL NOT NULL DEFAULT 0
)`;
const BUDGET_COLS = "run_id, max_steps, max_tokens, max_cost_usd, steps_used, tokens_used, cost_used";

/** Must run before any backfill: applyProjections writes v3 columns. */
function ensureV3Shapes(db: Database): void {
  const cols = (t: string) => q(db, `PRAGMA table_info(${t})`).all() as { name: string; notnull: number }[];
  if (cols("budgets").find((c) => c.name === "max_steps")?.notnull) {
    db.exec(BUDGETS_V3);
    db.exec(`INSERT INTO budgets_v3 (${BUDGET_COLS}) SELECT ${BUDGET_COLS} FROM budgets`);
    db.exec("DROP TABLE budgets");
    db.exec("ALTER TABLE budgets_v3 RENAME TO budgets");
  }
  if (!cols("proj_budget_window").some((c) => c.name === "win_steps_set")) {
    db.exec("ALTER TABLE proj_budget_window ADD COLUMN win_steps_set INTEGER NOT NULL DEFAULT 0");
  }
}

const RUNS_V5 = `CREATE TABLE runs_v5 (
  id TEXT PRIMARY KEY,
  parent_run_id TEXT REFERENCES runs(id),
  fork_event_id INTEGER,
  tier TEXT NOT NULL DEFAULT 'direct' CHECK (tier IN ('direct', 'plan', 'auto')),
  profile TEXT NOT NULL DEFAULT 'coding' CHECK (profile IN ('coding', 'file-research', 'desktop', 'tester')),
  status TEXT NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'approved', 'running', 'paused', 'succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted', 'done_unverified')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ended_at TEXT
)`;
const RUNS_COLS = "id, parent_run_id, fork_event_id, tier, profile, status, created_at, ended_at";
const IDX_RUNS_OPEN_V5 =
  "CREATE INDEX IF NOT EXISTS idx_runs_open ON runs(id) WHERE status NOT IN ('succeeded', 'failed', 'cancelled', 'timed_out', 'interrupted', 'done_unverified')";

/** Session projection tables for schema v6. Fresh DBs get them from schema.sql; old logs get them here. */
const SESSION_TABLES_V6 = [
  `CREATE TABLE IF NOT EXISTS proj_sessions (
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
    turn_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS proj_session_runs (
    run_id TEXT NOT NULL REFERENCES runs(id),
    turn_run_id TEXT NOT NULL,
    turn INTEGER NOT NULL,
    PRIMARY KEY (run_id, turn_run_id)
  )`,
  "CREATE INDEX IF NOT EXISTS idx_proj_session_runs_turn ON proj_session_runs(turn_run_id)",
];

function ensureSessionTables(db: Database): void {
  for (const ddl of SESSION_TABLES_V6) db.exec(ddl);
}

function runsStatusNeedsWidening(db: Database): boolean {
  const row = q(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'").get() as {
    sql: string;
  } | null;
  return !row?.sql.includes("done_unverified");
}

function widenRunsStatus(db: Database): void {
  db.exec(RUNS_V5);
  db.exec(`INSERT INTO runs_v5 (${RUNS_COLS}) SELECT ${RUNS_COLS} FROM runs`);
  db.exec("DROP TABLE runs");
  db.exec("ALTER TABLE runs_v5 RENAME TO runs");
  db.exec(IDX_RUNS_OPEN_V5);
}

function migrate(db: Database): void {
  // PRAGMA foreign_keys is a no-op inside a transaction, so toggle it outside.
  db.exec("PRAGMA foreign_keys=OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      // Re-read inside the lock: a concurrent opener may have migrated already.
      const cur = q(db, "SELECT MAX(version) AS version FROM schema_version").get() as { version: number };
      // Session projection tables are created idempotently on every open (no
      // version bump): old logs have no session.* events, so there is nothing
      // to backfill, and the version-pinned migration tests stay exact.
      ensureSessionTables(db);
      if (cur.version < SCHEMA_VERSION) {
        if (runsStatusNeedsWidening(db)) widenRunsStatus(db);
        ensureV3Shapes(db);
        backfillAllProjections(db);
        for (let v = cur.version + 1; v <= SCHEMA_VERSION; v++) q(db, "INSERT INTO schema_version (version) VALUES (?)").run(v);
      }
      db.exec("COMMIT");
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw e;
    }
    const violations = q(db, "PRAGMA foreign_key_check").all() as unknown[];
    if (violations.length > 0) throw new Error(`v5 migration left ${violations.length} foreign-key violations`);
  } finally {
    db.exec("PRAGMA foreign_keys=ON");
  }
}

export function startRun(db: Database, runId: string, opts: StartRunOptions = {}): void {
  const create = db.transaction(() => {
    q(
      db,
      "INSERT INTO runs (id, parent_run_id, fork_event_id, tier, profile, status) VALUES (?, ?, ?, ?, ?, 'proposed')",
    ).run(
      runId,
      opts.parentRunId ?? null,
      opts.forkEventId ?? null,
      opts.tier ?? "direct",
      opts.profile ?? "coding",
    );
    q(db, "INSERT INTO budgets (run_id, max_steps, max_tokens, max_cost_usd) VALUES (?, ?, ?, ?)").run(
      runId,
      opts.maxSteps ?? null,
      opts.maxTokens ?? null,
      opts.maxCostUsd ?? null,
    );
  });
  create();
}

export function isCountedStepEvent(kind: string, actor: string): boolean {
  return kind === "model.turn" && actor === "model";
}

function insertRow(
  db: Database,
  runId: string,
  parentId: number | null,
  seq: number,
  actor: Actor,
  kind: string,
  payloadV: number,
  text: string,
  tokensIn: number | null,
  tokensOut: number | null,
  costUsd: number | null,
): void {
  const ins = q(
    db,
    "INSERT INTO events (run_id, parent_id, seq, actor, kind, payload_v, payload, tokens_in, tokens_out, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(runId, parentId, seq, actor, kind, payloadV, text, tokensIn, tokensOut, costUsd);
  // Same transaction as the insert: a projection failure must fail the event write too.
  applyProjections(db, { id: Number(ins.lastInsertRowid), run_id: runId, seq, actor, kind, payload: text });
  const stepBump = isCountedStepEvent(kind, actor) ? 1 : 0;
  q(
    db,
    "UPDATE budgets SET steps_used = steps_used + ?, tokens_used = tokens_used + COALESCE(?, 0), cost_used = cost_used + COALESCE(?, 0) WHERE run_id = ?",
  ).run(stepBump, (tokensIn ?? 0) + (tokensOut ?? 0), costUsd ?? 0, runId);
  scheduleEventsAppended(db);
}

function readBack(db: Database, runId: string, seq: number): LogEvent {
  return q(db, "SELECT * FROM events WHERE run_id = ? AND seq = ?").get(runId, seq) as LogEvent;
}

function isBusy(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.includes("database is locked") || msg.includes("database table is locked");
}

const inEventTransaction = new WeakSet<object>();

/** `fn` must only touch the database: it is re-run when the write lock is busy. */
export function withEventTransaction<T>(db: Database, fn: () => T): T {
  if (inEventTransaction.has(db)) return fn();
  for (let attempt = 0; attempt < SEQ_RETRIES; attempt++) {
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if (isBusy(e) && attempt < SEQ_RETRIES - 1) continue;
      throw e;
    }
    inEventTransaction.add(db);
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      if (isBusy(e) && attempt < SEQ_RETRIES - 1) continue;
      throw e;
    } finally {
      inEventTransaction.delete(db);
    }
  }
  throw new Error("unreachable: event transaction retry loop exhausted");
}

function withRetrySeq(db: Database, runId: string, write: (seq: number) => number): number {
  if (inEventTransaction.has(db)) {
    const seqRow = q(db, "SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM events WHERE run_id = ?").get(runId) as {
      next: number;
    };
    return readBack(db, runId, write(seqRow.next)).seq;
  }
  for (let attempt = 0; attempt < SEQ_RETRIES; attempt++) {
    try {
      db.exec("BEGIN IMMEDIATE");
    } catch (e) {
      if (isBusy(e) && attempt < SEQ_RETRIES - 1) continue;
      throw e;
    }
    try {
      const seqRow = q(db, "SELECT COALESCE(MAX(seq), -1) + 1 AS next FROM events WHERE run_id = ?").get(runId) as {
        next: number;
      };
      const primarySeq = write(seqRow.next);
      const back = readBack(db, runId, primarySeq);
      db.exec("COMMIT");
      return back.seq;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite auto-rolls back on SQLITE_FULL / SQLITE_READONLY; swallow ROLLBACK's error so `e` is not masked.
      }
      const msg = e instanceof Error ? e.message : String(e);
      if ((msg.includes("UNIQUE constraint failed") || isBusy(e)) && attempt < SEQ_RETRIES - 1) continue;
      throw e;
    }
  }
  throw new Error("unreachable: seq retry loop exhausted");
}

const TERMINAL_STATUSES_SQL = "'succeeded','failed','cancelled','timed_out','interrupted','done_unverified'";
const TERMINAL_STATUS_SET: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
  "done_unverified",
]);
// Exact predicate match required for SQLite to use partial index idx_runs_open.
const SWEEP_SQL = `SELECT id, status FROM runs WHERE status NOT IN (${TERMINAL_STATUSES_SQL}) AND id != ?`;

const TRANSITIONS: Record<string, ReadonlySet<string>> = {
  proposed: new Set(["approved", "paused", "cancelled", "failed", "interrupted"]),
  approved: new Set(["running", "paused", "cancelled", "failed", "interrupted"]),
  running: new Set(["succeeded", "failed", "paused", "cancelled", "timed_out", "interrupted", "done_unverified"]),
  paused: new Set(["approved", "running", "failed", "cancelled", "interrupted"]),
  succeeded: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  timed_out: new Set(),
  interrupted: new Set(),
  done_unverified: new Set(),
};

function getLatestPauseReason(db: Database, runId: string): string | null {
  const rows = q(
    db,
    "SELECT kind, payload FROM events WHERE run_id = ? AND kind IN ('run.paused', 'run.status', 'plan.amendment_approved', 'ask.resolved', 'budget.reset') ORDER BY seq DESC",
  ).all(runId) as { kind: string; payload: string }[];
  for (const r of rows) {
    if (r.kind === "run.paused") {
      try {
        const parsed = JSON.parse(r.payload) as { reason?: string };
        return typeof parsed.reason === "string" ? parsed.reason : "unknown";
      } catch {
        return "unknown";
      }
    }
  }
  return null;
}

function checkTransition(db: Database, runId: string, status: RunStatus): void {
  const row = q(db, "SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
  if (!row) throw new Error(`run not found: ${runId}`);
  if (!TRANSITIONS[row.status]?.has(status)) {
    throw new Error(`illegal transition ${row.status} -> ${status} for run ${runId}`);
  }
  if (row.status === "paused" && status === "approved") {
    const pauseReason = getLatestPauseReason(db, runId);
    if (pauseReason !== "awaiting-plan-approval") {
      throw new Error(
        `illegal transition paused -> approved for run ${runId}: only allowed from awaiting-plan-approval (got ${pauseReason ?? "none"})`,
      );
    }
  }
  if (row.status === "paused" && status === "running") {
    const history = q(
      db,
      "SELECT seq, kind, payload FROM events WHERE run_id = ? AND kind IN ('run.status', 'run.paused', 'plan.amendment_approved', 'ask.resolved', 'budget.reset', 'pause.drift_detected') ORDER BY seq ASC",
    ).all(runId) as { seq: number; kind: string; payload: string }[];
    let lastApprovedSeq = -1;
    let lastPlanApprovalPauseSeq = -1;
    let lastAmendmentPauseSeq = -1;
    let lastAmendmentApprovedSeq = -1;
    let lastAskPauseSeq = -1;
    let lastAskResolvedSeq = -1;
    let lastBudgetPauseSeq = -1;
    let lastBudgetResetSeq = -1;

    for (const h of history) {
      if (h.kind === "run.status") {
        try {
          const p = JSON.parse(h.payload) as { status?: string };
          if (p.status === "approved") lastApprovedSeq = h.seq;
        } catch {}
      } else if (h.kind === "run.paused") {
        try {
          const p = JSON.parse(h.payload) as { reason?: string; askScope?: string };
          if (p.reason === "awaiting-plan-approval") lastPlanApprovalPauseSeq = h.seq;
          if (p.reason === "awaiting-amendment" || p.askScope === "amendment") lastAmendmentPauseSeq = h.seq;
          if (
            p.reason === "awaiting-ask" ||
            p.reason === "repeated_call" ||
            p.reason === "repeated_failures" ||
            p.reason === "no_progress"
          ) {
            lastAskPauseSeq = h.seq;
          }
          if (p.reason === "budget_threshold") lastBudgetPauseSeq = h.seq;
        } catch {}
      } else if (h.kind === "pause.drift_detected") {
        lastAskPauseSeq = h.seq;
      } else if (h.kind === "plan.amendment_approved") {
        lastAmendmentApprovedSeq = h.seq;
      } else if (h.kind === "ask.resolved") {
        lastAskResolvedSeq = h.seq;
      } else if (h.kind === "budget.reset") {
        lastBudgetResetSeq = h.seq;
      }
    }
    if (lastApprovedSeq < 0 || lastApprovedSeq < lastPlanApprovalPauseSeq) {
      throw new Error(`illegal transition paused -> running for run ${runId}: run has not been approved after plan pause`);
    }
    if (lastAmendmentPauseSeq >= 0 && lastAmendmentApprovedSeq < lastAmendmentPauseSeq) {
      throw new Error(
        `illegal transition paused -> running for run ${runId}: awaiting-amendment requires plan.amendment_approved before resume`,
      );
    }
    if (lastAskPauseSeq >= 0 && lastAskResolvedSeq < lastAskPauseSeq) {
      throw new Error(
        `illegal transition paused -> running for run ${runId}: awaiting-ask or drift requires ask.resolved before resume`,
      );
    }
    if (lastBudgetPauseSeq >= 0 && lastBudgetResetSeq < lastBudgetPauseSeq) {
      throw new Error(
        `illegal transition paused -> running for run ${runId}: budget_threshold pause requires budget.reset before resume`,
      );
    }
  }
}

const KERNEL_ONLY_EVENT_PREFIXES = [
  "budget.",
  "governor.",
  "lease.",
  "verifier.",
  "plan.",
  "constraint.",
  "checkpoint.",
  "rollback.",
  "compensation.",
  "process.",
  "toolset.",
];

const KERNEL_ONLY_EXACT_KINDS: ReadonlySet<string> = new Set([
  "tool.approved",
  "tool.denied",
  "node.entered",
  "loop.warn",
  "context.compact",
  "subgraph.emitted",
]);

const KERNEL_OR_USER_KINDS: ReadonlySet<string> = new Set([
  "policy.always_allow_changed",
  "plan.amendment_approved",
  "ask.resolved",
  "pause.drift_detected",
  "unconfirmed_effect",
  "secret.suspect",
  "secret.exposure",
  "secret.quarantined",
  "run.paused",
  "run.failed",
  "run.completed",
  "run.done_unverified",
  "run.interrupted",
]);

const USER_ONLY_KINDS: ReadonlySet<string> = new Set(["grant.recorded", "grant.denied", "grant.revoked"]);

// Daemon session lifecycle events, logged on the session's control run. The
// daemon writes them as kernel; a client-driven rename/archive path may log as
// user. Model and tool actors must never forge them.
const SESSION_EVENT_KINDS: ReadonlySet<string> = new Set([
  "session.created",
  "session.renamed",
  "session.archived",
  "session.unarchived",
  "session.deleted",
  "session.mode_changed",
  "session.model_changed",
  "session.turn_started",
  "session.handover",
]);

function checkEventActorRules(kind: string, actor: Actor): void {
  if (kind === "run.status") {
    throw new Error("run.status cannot be appended via raw appendEvent: use setRunStatus or finishRun");
  }
  if (SESSION_EVENT_KINDS.has(kind)) {
    if (actor !== "kernel" && actor !== "user") {
      throw new Error(`event kind ${kind} requires actor 'kernel' or 'user', got '${actor}'`);
    }
    return;
  }
  if (USER_ONLY_KINDS.has(kind)) {
    if (actor !== "user") {
      throw new Error(`event kind ${kind} requires actor 'user', got '${actor}'`);
    }
    return;
  }
  if (KERNEL_ONLY_EXACT_KINDS.has(kind)) {
    if (actor !== "kernel") {
      throw new Error(`event kind ${kind} is kernel-authoritative and cannot be emitted by actor '${actor}'`);
    }
    return;
  }
  if (KERNEL_OR_USER_KINDS.has(kind)) {
    if (actor !== "kernel" && actor !== "user") {
      throw new Error(`event kind ${kind} requires actor 'kernel' or 'user', got '${actor}'`);
    }
    return;
  }
  for (const prefix of KERNEL_ONLY_EVENT_PREFIXES) {
    if (kind.startsWith(prefix) && actor !== "kernel") {
      throw new Error(`event kind ${kind} is kernel-authoritative and cannot be emitted by actor '${actor}'`);
    }
  }
}

function isPostTerminalAllowedKind(kind: string): boolean {
  return (
    kind === "unconfirmed_effect" ||
    kind.startsWith("lease.") ||
    kind === "ask.resolved" ||
    kind === "context.compact" ||
    kind === "secret.suspect" ||
    kind === "secret.exposure" ||
    kind === "secret.quarantined" ||
    kind === "process.stopped" ||
    kind.startsWith("checkpoint.") ||
    kind.startsWith("rollback.") ||
    kind.startsWith("compensation.") ||
    kind.startsWith("audit.")
  );
}

function hasLiveWorkspaceLeaseForRun(stateDirInput: string | undefined, runId: string): boolean {
  try {
    const locksDir = existingStateSubdir(stateDirInput, "locks");
    if (!locksDir) return false;
    for (const entry of readdirSync(locksDir)) {
      if (!entry.endsWith(".lock")) continue;
      const full = join(locksDir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      const parsed = JSON.parse(readFileSync(full, "utf8")) as BootProcessIdentity & {
        runId?: string;
        supersededByNonce?: string;
      };
      if (parsed.runId === runId && !parsed.supersededByNonce && isLockProcessRecordAlive(parsed)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export interface SweepOptions {
  stateDir?: string;
  /** Test-only: runs after orphan selection and before each run is swept (to simulate concurrent status changes). */
  _beforeSweepRun?: (runId: string) => void;
}

class SweepSkip extends Error {}

export function sweepOrphans(db: Database, exceptRunId?: string, opts: SweepOptions = {}): string[] {
  const rows = q(db, SWEEP_SQL).all(exceptRunId ?? "") as { id: string; status: string }[];
  const out: string[] = [];
  for (const r of rows) {
    if (r.status === "paused") continue;
    if (isRunProcessLockAlive(opts.stateDir, r.id)) continue;
    if (hasLiveWorkspaceLeaseForRun(opts.stateDir, r.id)) continue;
    opts._beforeSweepRun?.(r.id);
    if (sweepSingleOrphanRun(db, r.id, opts.stateDir)) out.push(r.id);
  }
  return out;
}

function sweepSingleOrphanRun(db: Database, runId: string, stateDir: string | undefined): boolean {
  const update = q(
    db,
    "UPDATE runs SET status = 'interrupted', ended_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?",
  );
  try {
  withRetrySeq(db, runId, (s) => {
    const cur = q(db, "SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (!cur || cur.status === "paused" || TERMINAL_STATUS_SET.has(cur.status)) throw new SweepSkip();
    // A lock taken after the out-of-transaction check must still save the run.
    if (isRunProcessLockAlive(stateDir, runId) || hasLiveWorkspaceLeaseForRun(stateDir, runId)) throw new SweepSkip();
    checkTransition(db, runId, "interrupted");
    const events = q(
      db,
      "SELECT id, parent_id, kind, payload FROM events WHERE run_id = ? AND kind IN ('tool.approved', 'tool.result', 'tool.denied', 'unconfirmed_effect') ORDER BY seq ASC",
    ).all(runId) as { id: number; parent_id: number | null; kind: string; payload: string }[];

    const closedApprovedIds = new Set<number>();
    const closedProposalIds = new Set<number>();
    const approvedCandidates: { id: number; proposalId: number | null; tool: string; effectClass: string }[] = [];

    for (const ev of events) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(ev.payload) as Record<string, unknown>;
      } catch {}
      if (ev.kind === "tool.approved") {
        const toolName = typeof parsed.tool === "string" ? parsed.tool : "unknown";
        const tier = typeof parsed.tier === "string" ? parsed.tier : toolName === "read_file" ? "read" : "write";
        const effectClass =
          typeof parsed.effectClass === "string" ? parsed.effectClass : tier === "read" ? "read" : "file_write";
        if (effectClass !== "read") {
          const propId =
            typeof parsed.proposalId === "number"
              ? parsed.proposalId
              : typeof ev.parent_id === "number"
                ? ev.parent_id
                : null;
          approvedCandidates.push({ id: ev.id, proposalId: propId, tool: toolName, effectClass });
        }
      } else {
        if (typeof ev.parent_id === "number") {
          closedApprovedIds.add(ev.parent_id);
          closedProposalIds.add(ev.parent_id);
        }
        if (typeof parsed.approvedEventId === "number") closedApprovedIds.add(parsed.approvedEventId);
        if (typeof parsed.proposalId === "number") closedProposalIds.add(parsed.proposalId);
      }
    }

    let nextSeq = s;
    for (const cand of approvedCandidates) {
      const isClosed =
        closedApprovedIds.has(cand.id) || (cand.proposalId !== null && closedProposalIds.has(cand.proposalId));
      if (!isClosed) {
        const utext = preparePayloadText({
          approvedEventId: cand.id,
          proposalId: cand.proposalId,
          tool: cand.tool,
          effectClass: cand.effectClass,
          reason: "orphan_sweep_in_flight_mutation",
        }).text;
        insertRow(db, runId, cand.id, nextSeq++, "kernel", "unconfirmed_effect", 1, utext, null, null, null);
      }
    }
    const stext = preparePayloadText({ status: "interrupted" }).text;
    insertRow(db, runId, null, nextSeq, "kernel", "run.status", 1, stext, null, null, null);
    update.run(runId);
    return nextSeq;
  });
  } catch (e) {
    if (e instanceof SweepSkip) return false;
    throw e;
  }
  return true;
}

export interface FinishOptions {
  parentId?: number | null;
  actor: Actor;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
}

export function finishRun(
  db: Database,
  runId: string,
  kind: string,
  payload: unknown,
  status: RunStatus,
  opts: FinishOptions,
  emitStatusEvent = true,
): LogEvent {
  if (!opts.actor) throw new Error("actor is required: pass user, kernel, model, or tool");
  if (opts.actor === "model") {
    throw new Error("actor 'model' is not allowed to close or transition a run in finishRun");
  }
  if (!emitStatusEvent && opts.actor !== "kernel" && opts.actor !== "user") {
    throw new Error(`setRunStatus requires actor 'kernel' or 'user', got '${opts.actor}'`);
  }
  if (kind !== "run.status") {
    checkEventActorRules(kind, opts.actor);
  }
  if (opts.parentId != null) {
    const prow = q(db, "SELECT run_id FROM events WHERE id = ?").get(opts.parentId) as { run_id: string } | null;
    if (!prow) throw new Error(`parent event ${opts.parentId} does not exist`);
    if (prow.run_id !== runId) throw new Error(`parent event belongs to run ${prow.run_id}, not ${runId}`);
  }
  const prep = preparePayloadText(payload);
  const statusActor: Actor = opts.actor === "user" ? "user" : "kernel";
  const update = q(
    db,
    "UPDATE runs SET status = ?, ended_at = CASE WHEN ? IN ('succeeded','failed','cancelled','timed_out','interrupted','done_unverified') THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE ended_at END WHERE id = ?",
  );
  const seq = withRetrySeq(db, runId, (s) => {
    checkTransition(db, runId, status);
    let nextSeq = s;
    const primarySeq = nextSeq++;
    insertRow(
      db,
      runId,
      opts.parentId ?? null,
      primarySeq,
      opts.actor,
      kind,
      1,
      prep.text,
      opts.tokensIn ?? null,
      opts.tokensOut ?? null,
      opts.costUsd ?? null,
    );
    if (prep.secretSuspect && opts.actor !== "kernel" && kind !== "secret.suspect") {
      const suspectText = preparePayloadText({ sourceSeq: primarySeq, sourceKind: kind }).text;
      insertRow(db, runId, null, nextSeq++, "kernel", "secret.suspect", 1, suspectText, null, null, null);
    }
    if (emitStatusEvent) {
      const stext = preparePayloadText({ status }).text;
      insertRow(db, runId, opts.parentId ?? null, nextSeq++, statusActor, "run.status", 1, stext, null, null, null);
    }
    update.run(status, status, runId);
    return primarySeq;
  });
  return readBack(db, runId, seq);
}

export function setRunStatus(db: Database, runId: string, status: RunStatus, actor: Actor): LogEvent {
  if (actor !== "kernel" && actor !== "user") {
    throw new Error(`setRunStatus requires actor 'kernel' or 'user', got '${actor}'`);
  }
  return finishRun(db, runId, "run.status", { status }, status, { actor }, false);
}

export class GuardRejected extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(`append guard rejected: ${detail}`);
    this.name = "GuardRejected";
    this.detail = detail;
  }
}

export function appendEvent(
  db: Database,
  runId: string,
  kind: string,
  payload: unknown,
  opts: AppendOptions = {} as AppendOptions,
): LogEvent {
  return appendEventImpl(db, runId, kind, payload, opts, null);
}

/** `guard` runs in the insert's transaction, so no other writer can commit between the check and the event. */
export function appendEventGuarded(
  db: Database,
  runId: string,
  kind: string,
  payload: unknown,
  opts: AppendOptions,
  guard: () => string | null,
): LogEvent {
  return appendEventImpl(db, runId, kind, payload, opts, guard);
}

function appendEventImpl(
  db: Database,
  runId: string,
  kind: string,
  payload: unknown,
  opts: AppendOptions,
  guard: (() => string | null) | null,
): LogEvent {
  if (!opts.actor) throw new Error("actor is required: pass user, kernel, model, or tool");
  checkEventActorRules(kind, opts.actor);
  if (opts.parentId != null) {
    const prow = q(db, "SELECT run_id FROM events WHERE id = ?").get(opts.parentId) as { run_id: string } | null;
    if (!prow) throw new Error(`parent event ${opts.parentId} does not exist`);
    if (prow.run_id !== runId) throw new Error(`parent event belongs to run ${prow.run_id}, not ${runId}`);
  }
  const prep = preparePayloadText(payload);
  const seq = withRetrySeq(db, runId, (s) => {
    const runRow = q(db, "SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (!runRow) throw new Error(`run not found: ${runId}`);
    if (guard) {
      const rejected = guard();
      if (rejected !== null) throw new GuardRejected(rejected);
    }
    if (TERMINAL_STATUS_SET.has(runRow.status)) {
      if ((opts.actor !== "kernel" && opts.actor !== "user") || !isPostTerminalAllowedKind(kind)) {
        throw new Error(`cannot append ${kind} (actor=${opts.actor}) to terminal run ${runId} (status=${runRow.status})`);
      }
    }
    if (kind === "pause.drift_detected" && runRow.status !== "paused") {
      throw new Error(`pause.drift_detected is only valid while run is paused (got ${runRow.status})`);
    }
    let nextSeq = s;
    const primarySeq = nextSeq++;
    insertRow(
      db,
      runId,
      opts.parentId ?? null,
      primarySeq,
      opts.actor,
      kind,
      opts.payloadV ?? 1,
      prep.text,
      opts.tokensIn ?? null,
      opts.tokensOut ?? null,
      opts.costUsd ?? null,
    );
    if (prep.secretSuspect && opts.actor !== "kernel" && kind !== "secret.suspect") {
      const suspectText = preparePayloadText({ sourceSeq: primarySeq, sourceKind: kind }).text;
      insertRow(db, runId, null, nextSeq++, "kernel", "secret.suspect", 1, suspectText, null, null, null);
    }
    return primarySeq;
  });
  return readBack(db, runId, seq);
}

export function readRun(db: Database, runId: string): LogEvent[] {
  return q(db, "SELECT * FROM events WHERE run_id = ? ORDER BY seq ASC").all(runId) as LogEvent[];
}

export function budgetStatus(db: Database, runId: string): BudgetStatus {
  const row = q(
    db,
    "SELECT steps_used, max_steps, tokens_used, max_tokens, cost_used, max_cost_usd FROM budgets WHERE run_id = ?",
  ).get(runId) as {
    steps_used: number;
    max_steps: number | null;
    tokens_used: number;
    max_tokens: number | null;
    cost_used: number;
    max_cost_usd: number | null;
  } | null;
  if (!row) throw new Error(`no budget row for run ${runId}`);
  const reasons: string[] = [];
  if (row.max_steps !== null && row.steps_used >= row.max_steps) reasons.push(`steps ${row.steps_used}/${row.max_steps}`);
  if (row.max_tokens != null && row.tokens_used >= row.max_tokens) {
    reasons.push(`tokens ${row.tokens_used}/${row.max_tokens}`);
  }
  if (row.max_cost_usd != null && row.cost_used >= row.max_cost_usd) {
    reasons.push(`estimated_cost ${row.cost_used}/${row.max_cost_usd}`);
  }
  return {
    stepsUsed: row.steps_used,
    stepsMax: row.max_steps,
    tokensUsed: row.tokens_used,
    tokensMax: row.max_tokens,
    costUsed: row.cost_used,
    estimatedCostUsd: row.cost_used,
    costMax: row.max_cost_usd,
    exceeded: reasons.length > 0,
    reasons,
  };
}

export interface BudgetPolicyOptions {
  notifyOnly?: boolean;
}

function watchThresholds(stepsMax: number | null, tokensMax: number | null, costMax: number | null) {
  return {
    steps: stepsMax !== null && stepsMax > 0 ? Math.ceil(0.8 * stepsMax) : null,
    tokens: tokensMax !== null && tokensMax > 0 ? Math.ceil(0.8 * tokensMax) : null,
    cost: costMax !== null && costMax > 0 ? 0.8 * costMax : null,
  };
}

function hasUnknownCostTurnInWindow(db: Database, runId: string, lastResetSeq: number): boolean {
  return (
    q(
      db,
      "SELECT 1 FROM events WHERE run_id = ? AND seq > ? AND json_valid(payload) AND json_extract(payload, '$.usageEstimated') = 1 AND ((kind = 'model.turn' AND actor = 'model') OR (kind = 'model.response' AND actor = 'kernel' AND json_extract(payload, '$.purpose') = 'summary')) LIMIT 1",
    ).get(runId, lastResetSeq) != null
  );
}

export function budgetWindowStatus(db: Database, runId: string, policy: BudgetPolicyOptions = {}): BudgetWindowState {
  const base = budgetStatus(db, runId);
  const w = projectedBudgetWindow(db, runId);
  const baseSteps = w.base_steps;
  const baseTokens = w.base_tokens;
  const baseCostUsd = w.base_cost;
  const windowStepsMax = w.win_steps_set ? w.win_max_steps : base.stepsMax;
  const windowTokensMax = w.win_tokens_set ? w.win_max_tokens : base.tokensMax;
  const windowCostMax = w.win_cost_set ? w.win_max_cost : base.costMax;
  const notifyOnly = w.notify_only === null ? (policy.notifyOnly ?? false) : w.notify_only === 1;
  const watchSeqInWindow = w.watch_seq;
  const modelTurnsSinceWatch = w.turns_since_watch;

  const windowStepsUsed = Math.max(0, base.stepsUsed - baseSteps);
  const windowTokensUsed = Math.max(0, base.tokensUsed - baseTokens);
  const windowCostUsed = Math.max(0, base.costUsed - baseCostUsd);

  const reasons: string[] = [];
  const zeroCapBlocked =
    (windowStepsMax !== null && windowStepsMax <= 0) ||
    (windowTokensMax !== null && windowTokensMax <= 0) ||
    (windowCostMax !== null && windowCostMax <= 0);

  if (windowStepsMax !== null) {
    if (windowStepsMax <= 0) {
      reasons.push(`zero_cap:steps (${windowStepsMax})`);
    } else if (windowStepsUsed >= windowStepsMax) {
      reasons.push(`steps ${windowStepsUsed}/${windowStepsMax}`);
    }
  }

  if (windowTokensMax !== null) {
    if (windowTokensMax <= 0) {
      reasons.push(`zero_cap:tokens (${windowTokensMax})`);
    } else if (windowTokensUsed >= windowTokensMax) {
      reasons.push(`tokens ${windowTokensUsed}/${windowTokensMax}`);
    }
  }

  if (windowCostMax !== null) {
    if (windowCostMax <= 0) {
      reasons.push(`zero_cap:estimated_cost (${windowCostMax})`);
    } else if (windowCostUsed >= windowCostMax) {
      reasons.push(`estimated_cost ${windowCostUsed}/${windowCostMax}`);
    }
    if (hasUnknownCostTurnInWindow(db, runId, w.last_reset_seq)) {
      reasons.push("cost_unknown");
    }
  }

  const thresh = watchThresholds(windowStepsMax, windowTokensMax, windowCostMax);

  const hardWindowReached = reasons.length > 0;
  const watchAlreadyEmitted = watchSeqInWindow >= 0;
  const watchReached =
    !zeroCapBlocked &&
    (!hardWindowReached || watchAlreadyEmitted) &&
    ((thresh.steps !== null && windowStepsUsed >= thresh.steps) ||
      (thresh.tokens !== null && windowTokensUsed >= thresh.tokens) ||
      (thresh.cost !== null && windowCostUsed >= thresh.cost));

  const wrapUpTurnUsed = watchAlreadyEmitted && modelTurnsSinceWatch >= 1;
  const shouldPause = !notifyOnly && (zeroCapBlocked || hardWindowReached || wrapUpTurnUsed);

  return {
    stepsUsed: base.stepsUsed,
    stepsMax: base.stepsMax,
    windowStepsUsed,
    windowStepsMax,
    tokensUsed: base.tokensUsed,
    tokensMax: base.tokensMax,
    windowTokensUsed,
    windowTokensMax,
    costUsed: base.costUsed,
    estimatedCostUsd: base.estimatedCostUsd,
    costMax: base.costMax,
    windowCostUsed,
    windowCostMax,
    notifyOnly,
    zeroCapBlocked,
    watchReached,
    watchAlreadyEmitted,
    wrapUpTurnUsed,
    shouldPause,
    exceeded: hardWindowReached || wrapUpTurnUsed,
    reasons:
      reasons.length > 0
        ? reasons
        : wrapUpTurnUsed
          ? [`wrap_up_completed ${windowStepsUsed}${windowStepsMax !== null ? `/${windowStepsMax}` : ""}`]
          : [],
  };
}

export interface ResetBudgetWindowOptions {
  grantSteps?: number;
  grantTokens?: number | null;
  grantCostUsd?: number | null;
  notifyOnly?: boolean;
}

export function recordBudgetReset(db: Database, runId: string, opts: ResetBudgetWindowOptions = {}): LogEvent {
  const win = budgetWindowStatus(db, runId);
  const prev = projectedBudgetWindow(db, runId);
  const nextNotifyOnly = opts.notifyOnly ?? win.notifyOnly;
  const nextStepsMax: number | null = opts.grantSteps !== undefined ? opts.grantSteps : win.windowStepsMax;
  const nextTokensMax = opts.grantTokens !== undefined ? opts.grantTokens : win.windowTokensMax;
  const nextCostMax = opts.grantCostUsd !== undefined ? opts.grantCostUsd : win.windowCostMax;

  if (!nextNotifyOnly) {
    if (nextStepsMax !== null && nextStepsMax <= 0) {
      throw new Error(
        `zero-cap rule: cannot resume run ${runId} with windowMaxSteps=${nextStepsMax} without positive grantSteps or notifyOnly=true`,
      );
    }
    if (nextTokensMax !== null && nextTokensMax <= 0) {
      throw new Error(
        `zero-cap rule: cannot resume run ${runId} with windowMaxTokens=${nextTokensMax} without positive grantTokens or notifyOnly=true`,
      );
    }
    if (nextCostMax !== null && nextCostMax <= 0) {
      throw new Error(
        `zero-cap rule: cannot resume run ${runId} with windowMaxCostUsd=${nextCostMax} without positive grantCostUsd or notifyOnly=true`,
      );
    }
  }

  const thresh = watchThresholds(win.windowStepsMax, win.windowTokensMax, win.windowCostMax);
  const stepWatched = thresh.steps !== null && win.windowStepsUsed >= thresh.steps;
  const tokenWatched = thresh.tokens !== null && win.windowTokensUsed >= thresh.tokens;
  const costWatched = thresh.cost !== null && win.windowCostUsed >= thresh.cost;
  const clearWatch =
    nextNotifyOnly ||
    ((!stepWatched || opts.grantSteps !== undefined) &&
      (!tokenWatched || opts.grantTokens !== undefined) &&
      (!costWatched || opts.grantCostUsd !== undefined));
  const resetCost = opts.grantCostUsd !== undefined;

  return appendEvent(
    db,
    runId,
    "budget.reset",
    {
      baseSteps: opts.grantSteps !== undefined ? win.stepsUsed : prev.base_steps,
      baseTokens: opts.grantTokens !== undefined ? win.tokensUsed : prev.base_tokens,
      baseCostUsd: opts.grantCostUsd !== undefined ? win.costUsed : prev.base_cost,
      windowMaxSteps: nextStepsMax,
      windowMaxTokens: nextTokensMax,
      windowMaxCostUsd: nextCostMax,
      notifyOnly: nextNotifyOnly,
      resetCost,
      clearWatch,
    },
    { actor: "kernel" },
  );
}

const KNOWN_STATUSES: ReadonlySet<string> = new Set([
  "proposed",
  "approved",
  "running",
  "paused",
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
  "done_unverified",
]);

export function rebuildProjections(
  db: Database,
  runId: string,
): { status: RunStatus; steps: number; tokens: number; cost: number } {
  const events = readRun(db, runId);
  let status: RunStatus = "proposed";
  let tokens = 0;
  let cost = 0;
  let steps = 0;
  for (const e of events) {
    if (e.kind === "run.status" && (e.actor === "kernel" || e.actor === "user")) {
      try {
        const parsed = JSON.parse(e.payload) as { status: unknown };
        if (typeof parsed.status === "string" && KNOWN_STATUSES.has(parsed.status)) {
          status = parsed.status as RunStatus;
        }
      } catch {
        continue;
      }
    }
    if (isCountedStepEvent(e.kind, e.actor)) {
      steps++;
    }
    tokens += (e.tokens_in ?? 0) + (e.tokens_out ?? 0);
    cost += e.cost_usd ?? 0;
  }
  return { status, steps, tokens, cost };
}

function scrubSecretValuesWithFlag(s: string): { out: string; matchedSecretValue: boolean } {
  return scrubStringWithFlag(s);
}

function isSecretKeyName(key: string): boolean {
  const lower = key.toLowerCase();
  if (TELEMETRY_SAFE_KEYS.has(lower)) return false;
  return SECRET_SUBSTRINGS.some((s) => lower.includes(s));
}

export function scrubSecrets(
  value: unknown,
  seen = new WeakSet<object>(),
  tracker?: { secretSuspect: boolean },
): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean" || typeof value === "undefined") {
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out = value.map((v) => scrubSecrets(v, seen, tracker));
    seen.delete(value);
    return out;
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || typeof v === "number" || typeof v === "boolean") {
        out[k] = v;
      } else if (isSecretKeyName(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubSecrets(v, seen, tracker);
      }
    }
    seen.delete(value);
    return out;
  }
  if (typeof value === "string") {
    const { out, matchedSecretValue } = scrubSecretValuesWithFlag(value);
    if (matchedSecretValue && tracker) tracker.secretSuspect = true;
    return out;
  }
  return value;
}

function preparePayloadText(payload: unknown): { text: string; secretSuspect: boolean } {
  const tracker = { secretSuspect: false };
  const text = JSON.stringify(
    scrubSecrets(payload ?? {}, new WeakSet<object>(), tracker),
    (_k, v) => (typeof v === "bigint" ? `bigint:${v.toString()}` : v) as unknown,
  );
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_PAYLOAD_BYTES) {
    throw new Error(
      `payload ${bytes}B exceeds ${MAX_PAYLOAD_BYTES}B: store an artifact and reference artifact:<hash>`,
    );
  }
  return { text, secretSuspect: tracker.secretSuspect };
}
