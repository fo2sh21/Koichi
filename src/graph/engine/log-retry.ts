import type { SqlDb as Database } from "../../core/sqlite.ts";
import { finishRun, readRun, type LogEvent } from "../../core/event-log.ts";
import type { GraphRunOutcome } from "./types.ts";

export class WatchdogTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WatchdogTimeoutError";
  }
}

export class LogUnwritableFailure extends Error {
  constructor(operation: string, causeMessage: string) {
    super(`${operation}: ${causeMessage}`);
    this.name = "LogUnwritableFailure";
  }
}

export function getSqliteErrorInfo(err: unknown): { code: string; msg: string; isBusy: boolean; isStorage: boolean } {
  const msg = err instanceof Error ? err.message : String(err);
  const rawCode = (err as { code?: unknown } | null)?.code;
  const code = typeof rawCode === "string" ? rawCode : "";
  const isBusy =
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /database is locked|database table is locked/i.test(msg);
  const isStorage =
    isBusy ||
    code.startsWith("SQLITE_READONLY") ||
    code.startsWith("SQLITE_FULL") ||
    code.startsWith("SQLITE_IOERR") ||
    code.startsWith("SQLITE_CORRUPT") ||
    code.startsWith("SQLITE_PERM") ||
    code.startsWith("SQLITE_CANTOPEN") ||
    /readonly database|database or disk is full|disk I\/O error|query_only|log_unwritable/i.test(msg);
  return { code, msg, isBusy, isStorage };
}

export function withLogWriteRetry<T>(operation: string, fn: () => T): T {
  let lastErr: unknown;
  const maxAttempts = 2; // 1 initial attempt + 1 bounded retry per 37 §4
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      const info = getSqliteErrorInfo(err);
      if (!info.isStorage) {
        throw err;
      }
      // Transient BUSY or persistent storage failure both retry at most once synchronously, then enter fail-closed maintenance-read-only
    }
  }
  const finalInfo = getSqliteErrorInfo(lastErr);
  throw new LogUnwritableFailure(operation, finalInfo.msg);
}

export async function withLogWriteRetryAsync<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  const maxAttempts = 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const info = getSqliteErrorInfo(err);
      if (!info.isStorage) {
        throw err;
      }
    }
  }
  const finalInfo = getSqliteErrorInfo(lastErr);
  throw new LogUnwritableFailure(operation, finalInfo.msg);
}

export function safeReadRun(db: Database, runId: string): LogEvent[] {
  try {
    return readRun(db, runId);
  } catch {
    return [];
  }
}

export function enterMaintenanceReadOnly(
  db: Database,
  runId: string,
  stateObj: Record<string, unknown>,
  detail: string,
  releaseLeaseFn?: () => void,
): GraphRunOutcome {
  try {
    releaseLeaseFn?.();
  } catch {}
  try {
    const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (row && !["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(row.status)) {
      finishRun(
        db,
        runId,
        "run.failed",
        { reason: "log_unwritable", detail: detail.slice(0, 500) },
        "failed",
        { actor: "kernel" },
      );
    }
  } catch {
    // Log is completely unwritable: stop mutating state and return maintenanceReadOnly: true cleanly.
  }
  return {
    runId,
    status: "failed",
    terminal: true,
    reason: "log_unwritable",
    maintenanceReadOnly: true,
    state: stateObj,
    events: safeReadRun(db, runId),
  };
}

export function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

export function stripEphemeralFields(val: unknown): unknown {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(stripEphemeralFields);
  const rec = val as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k === "mtimeMs" || k === "preMtimeMs" || k === "postMtimeMs" || k === "durationMs") continue;
    out[k] = stripEphemeralFields(v);
  }
  return out;
}
