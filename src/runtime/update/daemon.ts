import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../core/sqlite.ts";
import { readDaemonEndpoint } from "../../daemon/endpoint.ts";
import { collectSessionTurnRuns } from "../../daemon/project-access.ts";
import { TERMINAL_RUN_STATUSES } from "../../daemon/runs-methods.ts";
import { connectLocal } from "../../client/transports.ts";
import type { ClientInfo } from "../../client/types.ts";
import { KOICHI_VERSION } from "../version.ts";

export interface IdleState {
  idle: boolean;
  activeRuns: string[];
  activeTurns: string[];
  sessionCount: number;
  note?: string;
}

export type DaemonSettleAction = "absent" | "shutdown-requested" | "busy-left";

export interface DaemonSettleResult {
  action: DaemonSettleAction;
  message: string;
  idle?: IdleState;
}

export interface DaemonConnector {
  close(): Promise<void>;
}

export interface DaemonSettleDeps {
  readEndpoint(dir: string | undefined): string | null;
  readIdle(dir: string): Promise<IdleState>;
  connect(dir: string): Promise<DaemonConnector>;
}

const UPDATE_CLIENT_INFO: ClientInfo = { name: "koichi-update", version: KOICHI_VERSION, kind: "agent" };

function endedTurnRunIds(db: { query(sql: string): { all(...a: unknown[]): unknown[] } }): Set<string> {
  const out = new Set<string>();
  const rows = db.query("SELECT payload FROM events WHERE kind = 'session.turn_ended'").all() as { payload: string }[];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.payload) as { runId?: unknown };
      if (typeof parsed.runId === "string" && parsed.runId.length > 0) out.add(parsed.runId);
    } catch {}
  }
  return out;
}

function listSessionIds(db: { query(sql: string): { all(...a: unknown[]): unknown[] } }): Set<string> {
  const rows = db.query("SELECT DISTINCT run_id AS id FROM events WHERE kind = 'session.created'").all() as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

export function idleFromSnapshot(dbPath: string): IdleState {
  const snapshotDir = mkdtempSync(join(tmpdir(), "lma-update-"));
  const copy = join(snapshotDir, "snapshot.db");
  try {
    const src = openDatabase(dbPath, { readonly: true });
    try {
      src.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
    } finally {
      src.close();
    }
    const snap = openDatabase(copy, { readonly: true });
    try {
      const sessions = listSessionIds(snap);
      const started = collectSessionTurnRuns(snap);
      const ended = endedTurnRunIds(snap);
      const activeTurns = [...started].filter((id) => !ended.has(id)).sort();
      const activeRuns: string[] = [];
      const rows = snap.query("SELECT id, status FROM runs").all() as { id: string; status: string }[];
      for (const row of rows) {
        if (TERMINAL_RUN_STATUSES.has(row.status)) continue;
        if (sessions.has(row.id)) continue;
        if (started.has(row.id)) continue;
        activeRuns.push(row.id);
      }
      activeRuns.sort();
      return { idle: activeTurns.length === 0 && activeRuns.length === 0, activeRuns, activeTurns, sessionCount: sessions.size };
    } finally {
      snap.close();
    }
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
}

export function readIdleState(stateDir: string, dbPath?: string): IdleState {
  const resolved = dbPath ?? join(stateDir, "harness.db");
  if (!existsSync(resolved)) return { idle: true, activeRuns: [], activeTurns: [], sessionCount: 0 };
  try {
    return idleFromSnapshot(resolved);
  } catch (e) {
    return {
      idle: false,
      activeRuns: [],
      activeTurns: [],
      sessionCount: 0,
      note: `could not read daemon state: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

const defaultDeps = (): DaemonSettleDeps => ({
  readEndpoint: (dir) => readDaemonEndpoint(dir),
  readIdle: async (dir) => readIdleState(dir),
  connect: (dir) => connectLocal({ stateDir: dir }, UPDATE_CLIENT_INFO),
});

export async function settleDaemonForUpdate(stateDir: string, deps?: DaemonSettleDeps): Promise<DaemonSettleResult> {
  const d = deps ?? defaultDeps();
  if (d.readEndpoint(stateDir) === null) {
    return {
      action: "absent",
      message: "no daemon is running for this state dir; the next client will start the new binary",
    };
  }
  let client: DaemonConnector;
  try {
    client = await d.connect(stateDir);
  } catch {
    return {
      action: "absent",
      message: "the daemon lock exists but the daemon is not reachable; the next client will start the new binary",
    };
  }
  try {
    const idle = await d.readIdle(stateDir);
    if (idle.idle) {
      return {
        action: "shutdown-requested",
        idle,
        message:
          "the daemon is idle; the update connection was released so its idle exit can stop it and the next client will start the new binary. " +
          "If the daemon was started without --idle-exit-ms, restart it manually to pick up the new binary.",
      };
    }
    const what: string[] = [];
    if (idle.activeRuns.length > 0) what.push(`${idle.activeRuns.length} active run(s)`);
    if (idle.activeTurns.length > 0) what.push(`${idle.activeTurns.length} session turn(s) in flight`);
    if (idle.note !== undefined) what.push(idle.note);
    return {
      action: "busy-left",
      idle,
      message:
        `the daemon is busy (${what.join("; ") || "state unreadable"}) and was left running; ` +
        "it will switch to the new binary after it exits (its idle exit already exists).",
    };
  } finally {
    try {
      await client.close();
    } catch {}
  }
}
