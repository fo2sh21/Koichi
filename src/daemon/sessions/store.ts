import type { ToolRegistry } from "../../tools/registry.ts";
import type { EffectClass } from "../../tools/contracts.ts";
import type { SkillSet } from "../../skills/skill-set.ts";
import type { SessionMcp } from "../../runtime/mcp-home.ts";
import { randomBytes } from "node:crypto";
import { unscrubHomeDir } from "../../core/checkpoint-multipath.ts";
import { appendEvent, readRun, scrubSecrets, setRunStatus, startRun } from "../../core/event-log.ts";
import {
  listProjectedSessions,
  projectedSession,
  sessionCost,
  sessionMaxTurn,
  sessionTurnRuns,
} from "../../core/session-projections.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { GraphExecutorOptions, PromptPart } from "../../graph/engine/types.ts";
import type { GrantRecord } from "../../gateway/grants.ts";
import { jsonRpcError } from "../dispatch.ts";
import type { SessionResolver } from "../fanout.ts";
import { runCanHandover } from "./run-setup.ts";
import type { OutsideItemRef } from "../../graph/engine/outside-open-ask.ts";
import { removeScratchDir } from "./scratch.ts";

export type SessionMode = "plan" | "build" | "smart" | "auto";

export interface PendingAsk {
  askId: string;
  argHash: string;
  proposalEventId: number;
  kind: string;
  askScope?: string;
  irreversible?: true;
  tool?: string;
  outsideRoot?: boolean;
  outsideItem?: OutsideItemRef;
  mcpDefHash?: string;
  effectiveEffectClass?: EffectClass;
  effectClassMissing?: true;
}

export interface SessionAllow {
  askId: string;
  clientId: string | null;
  kind: "human" | "agent" | null;
  channel: "pipe" | "stdio";
  human: boolean;
  program?: string;
  actsAsUser?: boolean;
  mcpDefHash?: string;
}

export interface UnsentPrompt {
  notes: PromptPart[];
  steers: PromptPart[];
  compact: boolean;
  message: PromptPart | null;
}

export interface ActiveTurn {
  runId: string;
  controller: AbortController;
  phase: "running" | "waiting" | "resuming";
  clientId?: string;
  stoppedByProgram?: string;
  pendingAsk: PendingAsk | null;
  execBase: GraphExecutorOptions;
  needsExecBase?: boolean;
  /** Set when the daemon shuts down, so a question stays open for the next start. */
  stopping?: true;
  /** Prompt inputs cleared when this turn started, restorable if setup never completed. */
  unsent?: UnsentPrompt;
  settled: Promise<void>;
}

export interface SessionRecord {
  sessionId: string;
  projectRoot: string;
  title?: string;
  mode: SessionMode;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  archived: boolean;
  costUsd: number;
  runIds: string[];
  turn: ActiveTurn | null;
  steerQueue: PromptPart[];
  btwNotes: PromptPart[];
  turnSeq: number;
  answeredAsks: Set<string>;
  sessionAllows: Map<string, SessionAllow>;
  sessionGrants: GrantRecord[];
  grantAsks: Map<GrantRecord, string>;
  envelopeRun?: string;
  pendingCompact: boolean;
  busy: boolean;
  lastRead: number;
  lastTurnEnd: number;
  /** The registry of the session's latest turn; asks and rewinds judge its tools by it. */
  registry?: ToolRegistry;
  /** False when opened by an unattended client such as koichi exec. */
  attended?: boolean;
  /** Session SkillSet, refreshed at the start of each turn. */
  skills?: SkillSet;
  /** Session MCP server set, reused across turns and stopped when the session ends or daemon stops. */
  mcp?: SessionMcp;
}

export interface SessionCreate {
  projectRoot: string;
  title?: string;
  mode: SessionMode;
  model?: string;
  effort?: SessionRecord["effort"];
  attended?: boolean;
  program?: string;
}

export interface SessionListQuery {
  archived?: boolean;
  limit?: number;
  before?: string;
  match?: (projectRoot: string) => boolean;
}

function deriveTitle(text: string): string | null {
  const first = text.split("\n", 1)[0]?.trim() ?? "";
  if (first.length === 0) return null;
  const scrubbed = String(scrubSecrets(first) ?? "").trim();
  if (scrubbed.length === 0) return null;
  return scrubbed.slice(0, 80).trim() || null;
}

function blankRecord(sessionId: string): SessionRecord {
  return {
    sessionId,
    projectRoot: "",
    mode: "build",
    archived: false,
    costUsd: 0,
    runIds: [],
    turn: null,
    steerQueue: [],
    btwNotes: [],
    turnSeq: 0,
    answeredAsks: new Set(),
    sessionAllows: new Map(),
    sessionGrants: [],
    grantAsks: new Map(),
    pendingCompact: false,
    busy: false,
    lastRead: 0,
    lastTurnEnd: 0,
  };
}

export class SessionStore implements SessionResolver {
  private readonly db: Database;
  private readonly live = new Map<string, SessionRecord>();

  constructor(db: Database) {
    this.db = db;
  }

  private refresh(rec: SessionRecord): SessionRecord | null {
    const row = projectedSession(this.db, rec.sessionId);
    if (!row) {
      this.live.delete(rec.sessionId);
      return null;
    }
    rec.projectRoot = unscrubHomeDir(row.project_root);
    if (row.title !== null) rec.title = row.title;
    else delete rec.title;
    rec.mode = row.mode as SessionMode;
    if (row.model !== null) rec.model = row.model;
    else delete rec.model;
    if (row.effort !== null) rec.effort = row.effort as SessionRecord["effort"];
    else delete rec.effort;
    rec.archived = row.archived === 1;
    rec.runIds = sessionTurnRuns(this.db, rec.sessionId).map((t) => t.runId);
    rec.turnSeq = sessionMaxTurn(this.db, rec.sessionId);
    rec.costUsd = sessionCost(this.db, rec.sessionId);
    rec.lastRead = row.last_read;
    rec.lastTurnEnd = row.last_turn_end;
    rec.pendingCompact = row.compact_pending === 1;
    if (rec.attended === undefined) {
      try {
        const created = readRun(this.db, rec.sessionId).find((e) => e.kind === "session.created");
        if (created) {
          const parsed = JSON.parse(created.payload) as { attended?: unknown };
          rec.attended = parsed.attended !== false;
        }
      } catch {
        rec.attended = true;
      }
    }
    return rec;
  }

  create(init: SessionCreate): SessionRecord {
    const sessionId = randomBytes(8).toString("hex");
    startRun(this.db, sessionId, { tier: "direct", profile: "coding" });
    setRunStatus(this.db, sessionId, "paused", "kernel");
    appendEvent(
      this.db,
      sessionId,
      "session.created",
      {
        projectRoot: init.projectRoot,
        mode: init.mode,
        ...(init.title !== undefined ? { title: init.title } : {}),
        ...(init.model !== undefined ? { model: init.model } : {}),
        ...(init.effort !== undefined ? { effort: init.effort } : {}),
        ...(init.attended === false ? { attended: false } : {}),
        ...(init.program !== undefined ? { program: init.program } : {}),
      },
      { actor: "user" },
    );
    const rec = blankRecord(sessionId);
    this.live.set(sessionId, rec);
    const hydrated = this.refresh(rec);
    if (!hydrated) throw jsonRpcError(ERROR_CODES.internal, `session ${sessionId} vanished after create`);
    return hydrated;
  }

  get(sessionId: string): SessionRecord | null {
    let rec = this.live.get(sessionId);
    if (!rec) {
      if (!projectedSession(this.db, sessionId)) return null;
      rec = blankRecord(sessionId);
      this.live.set(sessionId, rec);
    }
    return this.refresh(rec);
  }

  exists(sessionId: string): boolean {
    return projectedSession(this.db, sessionId) !== null;
  }

  registry(sessionId: string): ToolRegistry | undefined {
    return this.get(sessionId)?.registry;
  }

  runIds(sessionId: string): readonly string[] {
    if (!projectedSession(this.db, sessionId)) return [];
    return [sessionId, ...sessionTurnRuns(this.db, sessionId).map((t) => t.runId)];
  }

  all(): SessionRecord[] {
    const out: SessionRecord[] = [];
    let before: string | undefined;
    for (;;) {
      const page = listProjectedSessions(this.db, { limit: 1000, ...(before !== undefined ? { before } : {}) });
      for (const row of page.rows) {
        const rec = this.get(row.session_id);
        if (rec) out.push(rec);
      }
      if (page.next === null) return out;
      before = page.next;
    }
  }

  liveSessions(): SessionRecord[] {
    return [...this.live.values()];
  }

  list(query: SessionListQuery): { rows: SessionRecord[]; next: string | null } {
    let page;
    try {
      page = listProjectedSessions(this.db, {
        ...(query.archived !== undefined ? { archived: query.archived } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.before !== undefined ? { before: query.before } : {}),
        ...(query.match !== undefined ? { match: query.match } : {}),
      });
    } catch {
      throw jsonRpcError(ERROR_CODES.invalid_params, `invalid before cursor: ${query.before}`);
    }
    const rows: SessionRecord[] = [];
    for (const row of page.rows) {
      const rec = this.get(row.session_id);
      if (rec) rows.push(rec);
    }
    return { rows, next: page.next };
  }

  activeTurnCount(): number {
    let n = 0;
    for (const rec of this.live.values()) {
      if (rec.turn !== null) n++;
    }
    return n;
  }

  private mutate(sessionId: string, kind: string, payload: Record<string, unknown>, program?: string): SessionRecord {
    const rec = this.get(sessionId);
    if (!rec) throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
    appendEvent(this.db, sessionId, kind, { ...payload, ...(program !== undefined ? { program } : {}) }, { actor: "user" });
    const updated = this.refresh(rec);
    if (!updated) throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
    return updated;
  }

  rename(sessionId: string, title: string, program?: string): SessionRecord {
    return this.mutate(sessionId, "session.renamed", { title }, program);
  }

  markRead(sessionId: string, actor: "kernel" | "user"): SessionRecord {
    const rec = this.get(sessionId);
    if (!rec) throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
    const ev = appendEvent(this.db, sessionId, "session.read", {}, { actor });
    const updated = this.refresh(rec);
    if (updated) return updated;
    rec.lastRead = ev.id;
    return rec;
  }

  ensureTitle(sessionId: string, text: string): void {
    const rec = this.get(sessionId);
    if (!rec || rec.title !== undefined) return;
    const title = deriveTitle(text);
    if (title === null) return;
    appendEvent(this.db, sessionId, "session.renamed", { title }, { actor: "kernel" });
    this.refresh(rec);
  }

  archive(sessionId: string, program?: string): SessionRecord {
    return this.mutate(sessionId, "session.archived", {}, program);
  }

  unarchive(sessionId: string, program?: string): SessionRecord {
    return this.mutate(sessionId, "session.unarchived", {}, program);
  }

  delete(sessionId: string, program?: string): string {
    const rec = this.get(sessionId);
    if (!rec) throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
    if (rec.turn) throw jsonRpcError(ERROR_CODES.invalid_state, `turn ${rec.turn.runId} is running`);
    appendEvent(this.db, sessionId, "session.deleted", { ...(program !== undefined ? { program } : {}) }, { actor: "user" });
    this.live.delete(sessionId);
    removeScratchDir(sessionId);
    return sessionId;
  }

  setMode(sessionId: string, mode: SessionMode, program?: string): SessionRecord {
    return this.mutate(sessionId, "session.mode_changed", { mode }, program);
  }

  setModel(sessionId: string, model: string, effort?: SessionRecord["effort"], program?: string): SessionRecord {
    return this.mutate(
      sessionId,
      "session.model_changed",
      {
        model,
        ...(effort !== undefined ? { effort } : {}),
      },
      program,
    );
  }

  beginTurn(sessionId: string, opts?: { fileOp?: boolean; clientId?: string }): { runId: string; turn: number; previousRunId: string | null; handoverUntilSeq?: number } {
    const rec = this.get(sessionId);
    if (!rec) throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
    let control: ReturnType<typeof readRun> = [];
    try {
      control = readRun(this.db, sessionId);
    } catch {}
    const fileOpRuns = new Set<string>();
    const fileOpSeqs = new Set<number>();
    for (const e of control) {
      if (e.kind !== "session.turn_started") continue;
      try {
        const p = JSON.parse(e.payload) as { runId?: unknown; fileOp?: unknown };
        if (p.fileOp !== true) continue;
        fileOpSeqs.add(e.seq);
        if (typeof p.runId === "string") fileOpRuns.add(p.runId);
      } catch {}
    }
    const candidates = sessionTurnRuns(this.db, sessionId)
      .map((t) => t.runId)
      .reverse()
      .filter((id) => !fileOpRuns.has(id) && this.db.query("SELECT 1 AS one FROM runs WHERE id = ?").get(id) !== null);
    const prev = candidates.find((id) => runCanHandover(this.db, id)) ?? candidates[0] ?? null;
    let handoverFrom = prev;
    let handoverUntilSeq: number | undefined;
    try {
      let lastStart = -1;
      let lastRewound: { seq: number; runId: string; cutSeq: number } | null = null;
      for (const e of control) {
        if (e.kind === "session.turn_started") {
          if (!fileOpSeqs.has(e.seq)) lastStart = e.seq;
        }
        else if ((e.kind === "session.rewound" || e.kind === "session.forked") && e.actor === "kernel") {
          try {
            const p = JSON.parse(e.payload) as { runId?: unknown; cutSeq?: unknown };
            if (typeof p.runId === "string" && typeof p.cutSeq === "number") {
              lastRewound = { seq: e.seq, runId: p.runId, cutSeq: p.cutSeq };
            }
          } catch {}
        }
      }
      if (lastRewound && lastRewound.seq > lastStart) {
        if (this.db.query("SELECT 1 AS one FROM runs WHERE id = ?").get(lastRewound.runId) !== null) {
          handoverFrom = lastRewound.runId;
          handoverUntilSeq = lastRewound.cutSeq;
        }
      }
    } catch {}
    const turn = sessionMaxTurn(this.db, sessionId) + 1;
    const runId = `${sessionId}-t${turn}`;
    appendEvent(this.db, sessionId, "session.turn_started", { runId, turn, ...(opts?.fileOp === true ? { fileOp: true } : {}), ...(opts?.clientId !== undefined ? { clientId: opts.clientId } : {}) }, { actor: "kernel" });
    const updated = this.refresh(rec);
    if (!updated) throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
    return { runId, turn, previousRunId: handoverFrom, ...(handoverUntilSeq === undefined ? {} : { handoverUntilSeq }) };
  }

  add(sessionId: string, runId: string): void {
    let rec = this.get(sessionId);
    if (!rec) {
      startRun(this.db, sessionId, { tier: "direct", profile: "coding" });
      setRunStatus(this.db, sessionId, "paused", "kernel");
      appendEvent(this.db, sessionId, "session.created", { projectRoot: "/", mode: "build" }, { actor: "kernel" });
      rec = this.get(sessionId);
      if (!rec) throw jsonRpcError(ERROR_CODES.internal, `session ${sessionId} vanished after create`);
    }
    const turn = sessionMaxTurn(this.db, sessionId) + 1;
    appendEvent(this.db, sessionId, "session.turn_started", { runId, turn }, { actor: "kernel" });
    this.refresh(rec);
  }
}
