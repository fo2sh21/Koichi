import { projectedAlwaysAllow } from "../core/projections.ts";
import { loadTranscriptItem } from "../core/transcript.ts";
import { appendEvent, type Actor, type LogEvent } from "../core/event-log.ts";
import { canonicalJson } from "../core/jcs.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { sha256Hex } from "../core/state-dir.ts";

export type GrantScope = "once" | "run" | "project";

export interface GrantRecord {
  scope: GrantScope;
  tool: string;
  grantKey: string;
  argHash?: string;
  taint: boolean;
  registryVersion: string;
  program?: string;
}

export interface DenialRecord {
  tool: string;
  grantKey: string;
  argHash: string;
  registryVersion: string;
  note?: string;
  human?: boolean;
  program?: string;
}

export interface DenialNote {
  note?: string;
  human?: boolean;
  program?: string;
}

export interface GrantRow {
  eventId: number;
  kind: "grant" | "denial";
  scope: GrantScope | null;
  tool: string;
  grantKey: string;
  argHash: string | null;
  taint: boolean;
  registryVersion: string;
  revoked: boolean;
  used: boolean;
}

interface GrantRowRaw {
  event_id: number;
  kind: string;
  scope: string | null;
  tool: string;
  grant_key: string;
  arg_hash: string | null;
  taint: number;
  registry_version: string;
  revoked: number;
  used: number;
}

export function argHash(tool: string, args: unknown): string {
  return sha256Hex(canonicalJson([tool, args]));
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}

function requireRegistryVersion(value: unknown): string {
  return requireNonEmptyString(value, "registryVersion");
}

export function recordGrant(db: Database, runId: string, grant: GrantRecord, actor: Actor): LogEvent {
  const scope = grant.scope;
  if (scope !== "once" && scope !== "run" && scope !== "project") {
    throw new Error(`scope must be 'once', 'run', or 'project', got '${String(scope)}'`);
  }
  const tool = requireNonEmptyString(grant.tool, "tool");
  const grantKey = requireNonEmptyString(grant.grantKey, "grantKey");
  const registryVersion = requireRegistryVersion(grant.registryVersion);
  if (typeof grant.taint !== "boolean") {
    throw new Error("taint must be a boolean");
  }
  let argHashValue: string | undefined;
  if (scope === "once") {
    argHashValue = requireNonEmptyString(grant.argHash, "argHash");
  } else if (grant.argHash !== undefined) {
    argHashValue = requireNonEmptyString(grant.argHash, "argHash");
  }
  return appendEvent(
    db,
    runId,
    "grant.recorded",
    {
      scope,
      tool,
      grantKey,
      ...(argHashValue !== undefined ? { argHash: argHashValue } : {}),
      taint: grant.taint,
      registryVersion,
      ...(grant.program !== undefined ? { program: grant.program } : {}),
    },
    { actor },
  );
}

export function recordDenial(db: Database, runId: string, denial: DenialRecord, actor: Actor): LogEvent {
  const tool = requireNonEmptyString(denial.tool, "tool");
  const grantKey = requireNonEmptyString(denial.grantKey, "grantKey");
  const argHashValue = requireNonEmptyString(denial.argHash, "argHash");
  const registryVersion = requireRegistryVersion(denial.registryVersion);
  return appendEvent(
    db,
    runId,
    "grant.denied",
    {
      tool,
      grantKey,
      argHash: argHashValue,
      registryVersion,
      ...(denial.note ? { note: denial.note } : {}),
      ...(denial.human !== undefined ? { human: denial.human } : {}),
      ...(denial.program !== undefined ? { program: denial.program } : {}),
    },
    { actor },
  );
}

export function revokeGrant(
  db: Database,
  runId: string,
  grantEventId: number,
  actor: Actor,
): LogEvent {
  if (typeof grantEventId !== "number" || !Number.isInteger(grantEventId)) {
    throw new Error("grantEventId must be an integer");
  }
  return appendEvent(db, runId, "grant.revoked", { grantEventId }, { actor });
}

function toGrantRow(raw: GrantRowRaw): GrantRow {
  const kind = raw.kind === "grant" ? "grant" : "denial";
  const scope = raw.scope === "once" || raw.scope === "run" || raw.scope === "project" ? raw.scope : null;
  return {
    eventId: raw.event_id,
    kind,
    scope,
    tool: raw.tool,
    grantKey: raw.grant_key,
    argHash: raw.arg_hash,
    taint: raw.taint !== 0,
    registryVersion: raw.registry_version,
    revoked: raw.revoked !== 0,
    used: raw.used !== 0,
  };
}

const GRANT_ROW_COLUMNS =
  "event_id, kind, scope, tool, grant_key, arg_hash, taint, registry_version, revoked, used";

export function listGrants(db: Database, runId: string): GrantRow[] {
  const rows = db
    .query(`SELECT ${GRANT_ROW_COLUMNS} FROM proj_grants WHERE run_id = ? ORDER BY event_id`)
    .all(runId) as GrantRowRaw[];
  return rows.map(toGrantRow);
}

export function activeGrants(db: Database, runId: string, registryVersion: string): GrantRow[] {
  const rows = db
    .query(
      `SELECT ${GRANT_ROW_COLUMNS} FROM proj_grants WHERE run_id = ? AND kind = 'grant' AND revoked = 0 AND used = 0 AND registry_version = ? ORDER BY event_id`,
    )
    .all(runId, registryVersion) as GrantRowRaw[];
  return rows.map(toGrantRow);
}

export function onceGrantSpentBySkip(
  db: Database,
  runId: string,
  grantEventId: number,
  tool: string,
): boolean {
  const skips = db
    .query("SELECT id, payload FROM events WHERE run_id = ? AND kind = 'tool.result' AND id > ?")
    .all(runId, grantEventId) as { id: number; payload: string }[];
  for (const row of skips) {
    let result: { proposalId?: unknown; reason?: unknown };
    try {
      result = JSON.parse(row.payload) as { proposalId?: unknown; reason?: unknown };
    } catch {
      continue;
    }
    if (result.reason !== "skipped_after_failure") continue;
    if (typeof result.proposalId !== "number") continue;
    const prop = db
      .query("SELECT payload FROM events WHERE id = ? AND run_id = ?")
      .get(result.proposalId, runId) as { payload: string } | null;
    if (!prop) continue;
    let proposed: { tool?: unknown };
    try {
      proposed = JSON.parse(prop.payload) as { tool?: unknown };
    } catch {
      continue;
    }
    if (proposed.tool === tool) return true;
  }
  return false;
}

interface LatestDenial {
  seq: number;
  note?: string;
  human?: boolean;
  program?: string;
}

function latestDenial(db: Database, runId: string, grantKey: string, hash: string): LatestDenial | null {
  const rows = db
    .query("SELECT seq, payload FROM events WHERE run_id = ? AND kind = 'grant.denied' ORDER BY seq DESC")
    .all(runId) as { seq: number; payload: string }[];
  for (const row of rows) {
    let p: { grantKey?: unknown; argHash?: unknown; note?: unknown; human?: unknown; program?: unknown };
    try {
      p = JSON.parse(row.payload) as { grantKey?: unknown; argHash?: unknown; note?: unknown; human?: unknown; program?: unknown };
    } catch {
      continue;
    }
    if (p.grantKey === grantKey && p.argHash === hash) {
      return {
        seq: row.seq,
        ...(typeof p.note === "string" && p.note.length > 0 ? { note: p.note } : {}),
        ...(typeof p.human === "boolean" ? { human: p.human } : {}),
        ...(typeof p.program === "string" && p.program.length > 0 ? { program: p.program } : {}),
      };
    }
  }
  return null;
}

function hasNewerUserInput(db: Database, runId: string, denial: LatestDenial, grantKey: string, hash: string): boolean {
  const answered = db
    .query(
      "SELECT 1 AS one FROM events WHERE run_id = ? AND kind = 'ask.resolved' AND seq > ? AND json_extract(payload, '$.answer') IS NOT NULL LIMIT 1",
    )
    .get(runId, denial.seq) as { one: number } | null;
  if (answered !== null) return true;
  const denials = db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'grant.denied' AND seq > ?")
    .all(runId, denial.seq) as { payload: string }[];
  for (const row of denials) {
    let p: { grantKey?: unknown; argHash?: unknown; note?: unknown; human?: unknown };
    try {
      p = JSON.parse(row.payload) as { grantKey?: unknown; argHash?: unknown; note?: unknown; human?: unknown };
    } catch {
      continue;
    }
    if (typeof p.note === "string" && p.note.length > 0 && p.human !== false && (p.grantKey !== grantKey || p.argHash !== hash)) {
      return true;
    }
  }
  const texts = db
    .query("SELECT blob_ref FROM proj_transcript WHERE run_id = ? AND item_kind = 'user_text' AND seq > ?")
    .all(runId, denial.seq) as { blob_ref: string }[];
  for (const row of texts) {
    let item: { kind: string; text?: unknown };
    try {
      item = loadTranscriptItem(db, row.blob_ref);
    } catch {
      continue;
    }
    // The denial's own note is delivered as user_text when the call is denied again; that echo is not newer input.
    if (item.kind === "user_text" && item.text !== denial.note) return true;
  }
  return false;
}

export function deniedHash(db: Database, runId: string, grantKey: string, hash: string): boolean {
  const denial = latestDenial(db, runId, grantKey, hash);
  if (denial === null) return false;
  return !hasNewerUserInput(db, runId, denial, grantKey, hash);
}

export function denialNote(db: Database, runId: string, grantKey: string, hash: string): DenialNote | undefined {
  const denial = latestDenial(db, runId, grantKey, hash);
  if (denial === null) return undefined;
  if (hasNewerUserInput(db, runId, denial, grantKey, hash)) return undefined;
  return {
    ...(denial.note !== undefined ? { note: denial.note } : {}),
    ...(denial.human !== undefined ? { human: denial.human } : {}),
    ...(denial.program !== undefined ? { program: denial.program } : {}),
  };
}

export const ALWAYS_ALLOW_GRANT_KEY = "always_allow";
export const ALLOW_ALL_AUTO = "allow-all is not allowed for unattended auto runs";

export function recordAlwaysAllowGrant(db: Database, runId: string, registryVersion: string): LogEvent {
  return recordGrant(db, runId, { scope: "run", tool: "write_file", grantKey: ALWAYS_ALLOW_GRANT_KEY, taint: false, registryVersion }, "user");
}

export function runAllowAll(db: Database, runId: string, registryVersion: string): boolean {
  return activeGrants(db, runId, registryVersion).some((g) => g.scope === "run" && g.grantKey === ALWAYS_ALLOW_GRANT_KEY);
}

export function runAlwaysAllow(db: Database, runId: string, registryVersion: string): boolean {
  return projectedAlwaysAllow(db, runId) || runAllowAll(db, runId, registryVersion);
}

export const USER_DENIED_NO_NOTE = "denied by the user. Do not retry this call; continue another way, or ask the user what they want instead.";

export function denialReason(denial: DenialNote | undefined): string {
  if (denial?.program !== undefined) {
    if (denial.note !== undefined) return `denied by ${denial.program}, acting for the user: ${denial.note}`;
    return `denied by ${denial.program}, acting for the user. Do not retry this call; continue another way, or ask the user what they want instead.`;
  }
  if (denial?.note !== undefined) return denial.human === true ? `denied by the user: ${denial.note}` : `denied by an agent client: ${denial.note}`;
  if (denial?.human === true) return USER_DENIED_NO_NOTE;
  if (denial?.human === false) return "denied by an agent client. Do not retry this call.";
  return "denied earlier in this run with the same arguments";
}
