import { readDbBlob } from "../core/db-blobs.ts";
import { onEventsAppended, scrubSecrets, type LogEvent } from "../core/event-log.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { decodeTranscriptItem } from "../core/transcript.ts";
import { DeltaParams, EventParams } from "../protocol/events.ts";
import { askIdAtPause, askIdBeforeRow } from "./ask-id.ts";
import { projectEvents } from "./project.ts";
import type { ToolRegistry } from "../tools/registry.ts";

function optionalRegistry(registry: ToolRegistry | undefined): { registry?: ToolRegistry } {
  return registry ? { registry } : {};
}

export interface SessionResolver {
  exists(sessionId: string): boolean;
  runIds(sessionId: string): readonly string[];
  registry?(sessionId: string): ToolRegistry | undefined;
}

export class MemorySessionResolver implements SessionResolver {
  private readonly runs = new Map<string, Set<string>>();

  add(sessionId: string, runId: string): void {
    let set = this.runs.get(sessionId);
    if (!set) {
      set = new Set();
      this.runs.set(sessionId, set);
    }
    set.add(runId);
  }

  remove(sessionId: string, runId: string): void {
    const set = this.runs.get(sessionId);
    if (!set) return;
    set.delete(runId);
    if (set.size === 0) this.runs.delete(sessionId);
  }

  exists(sessionId: string): boolean {
    return this.runs.has(sessionId);
  }

  runIds(sessionId: string): readonly string[] {
    return [...(this.runs.get(sessionId) ?? [])];
  }
}

export interface FanoutSink {
  send(method: string, params: unknown): void;
  bufferedBytes(): number;
  close(): void;
  readonly closed: boolean;
}

export interface SubscribeResult {
  subId: number;
  cursor: number;
  unsubscribe(): void;
}

export interface FanoutOptions {
  db: Database;
  sessions: SessionResolver;
  pollMs?: number;
  highWaterBytes?: number;
  slowClientMs?: number;
}

interface Sub {
  id: number;
  sessionId: string;
  owner: string;
  sink: FanoutSink;
  lastSent: number;
  highSince: number | null;
  blocked: boolean;
}

function placeholders(n: number): string {
  return new Array<string>(n).fill("?").join(",");
}

export class Fanout {
  private readonly db: Database;
  private readonly sessions: SessionResolver;
  private readonly pollMs: number;
  private readonly highWaterBytes: number;
  private readonly slowClientMs: number;
  private readonly subs = new Map<number, Sub>();
  private nextSubId = 1;
  private lastGlobalMax = 0;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly detach: () => void;
  private closedFlag = false;
  private readonly firstIds = new Map<string, number>();

  constructor(opts: FanoutOptions) {
    this.db = opts.db;
    this.sessions = opts.sessions;
    this.pollMs = opts.pollMs ?? 250;
    this.highWaterBytes = opts.highWaterBytes ?? 262144;
    this.slowClientMs = opts.slowClientMs ?? 10000;
    this.detach = onEventsAppended(this.db, () => {
      this.pumpAll();
    });
    this.timer = setInterval(() => {
      this.poll();
    }, this.pollMs);
  }

  maxEventId(sessionId: string): number {
    const runIds = this.sessions.runIds(sessionId);
    if (runIds.length === 0) return 0;
    const row = this.db
      .query(`SELECT MAX(id) AS m FROM events WHERE run_id IN (${placeholders(runIds.length)})`)
      .get(...runIds) as { m: number | null };
    return row.m ?? 0;
  }

  subscribe(sessionId: string, fromCursor: number | undefined, sink: FanoutSink, owner: string): SubscribeResult {
    if (!this.sessions.exists(sessionId)) {
      throw Object.assign(new Error(`unknown session: ${sessionId}`), { code: "session_not_found" });
    }
    const sub: Sub = {
      id: this.nextSubId++,
      sessionId,
      owner,
      sink,
      lastSent: fromCursor ?? 0,
      highSince: null,
      blocked: true,
    };
    const cursor = this.maxEventId(sessionId);
    this.subs.set(sub.id, sub);
    setTimeout(() => {
      if (this.subs.get(sub.id) === sub) this.pump(sub);
    }, 0);
    return {
      subId: sub.id,
      cursor,
      unsubscribe: () => {
        this.subs.delete(sub.id);
      },
    };
  }

  unsubscribe(subId: number): boolean {
    return this.subs.delete(subId);
  }

  unsubscribeBySession(sessionId: string, owner: string): number {
    let removed = 0;
    for (const sub of [...this.subs.values()]) {
      if (sub.sessionId === sessionId && sub.owner === owner) {
        this.subs.delete(sub.id);
        removed++;
      }
    }
    return removed;
  }

  publishDelta(sessionId: string, params: unknown): void {
    const checked = DeltaParams.parse(params);
    for (const sub of this.subs.values()) {
      if (sub.sessionId !== sessionId) continue;
      if (sub.sink.closed) continue;
      try {
        sub.sink.send("delta", checked);
      } catch {}
    }
  }

  subscriberCount(sessionId: string): number {
    let n = 0;
    for (const sub of this.subs.values()) {
      if (sub.sessionId === sessionId && !sub.sink.closed) n++;
    }
    return n;
  }

  close(): void {
    if (this.closedFlag) return;
    this.closedFlag = true;
    clearInterval(this.timer);
    this.detach();
    this.subs.clear();
  }

  private poll(): void {
    if (this.closedFlag || this.subs.size === 0) return;
    for (const sub of [...this.subs.values()]) {
      if (sub.blocked) this.pump(sub);
    }
    let max = 0;
    try {
      max = (this.db.query("SELECT MAX(id) AS m FROM events").get() as { m: number | null }).m ?? 0;
    } catch {
      return;
    }
    if (max === this.lastGlobalMax) return;
    this.lastGlobalMax = max;
    this.pumpAll();
  }

  private pumpAll(): void {
    for (const sub of [...this.subs.values()]) {
      if (sub.sink.closed) {
        this.subs.delete(sub.id);
        continue;
      }
      this.pump(sub);
    }
  }

  private pressured(sub: Sub): boolean {
    let buffered = 0;
    try {
      buffered = sub.sink.bufferedBytes();
    } catch {
      return false;
    }
    if (buffered <= this.highWaterBytes) {
      sub.highSince = null;
      return false;
    }
    const now = Date.now();
    if (buffered > this.highWaterBytes * 2) {
      try {
        sub.sink.close();
      } catch {}
      this.subs.delete(sub.id);
      return true;
    }
    if (sub.highSince === null) {
      sub.highSince = now;
      return true;
    }
    if (now - sub.highSince > this.slowClientMs) {
      try {
        sub.sink.close();
      } catch {}
      this.subs.delete(sub.id);
    }
    return true;
  }

  private runMode(runId: string, sessionId: string): { mode: "plan" | "build" | "auto"; model: string } {
    let mode: "plan" | "build" | "auto" | null = null;
    let model = "unknown";
    try {
      const srow = this.db
        .query("SELECT mode, model FROM proj_sessions WHERE run_id = ?")
        .get(sessionId) as { mode: string | null; model: string | null } | null;
      if (srow) {
        if (srow.mode === "plan" || srow.mode === "build" || srow.mode === "auto") mode = srow.mode;
        if (typeof srow.model === "string" && srow.model.trim().length > 0) {
          const scrubbed = scrubSecrets(srow.model.trim());
          if (typeof scrubbed === "string" && scrubbed.length > 0) model = scrubbed.slice(0, 256);
        }
      }
    } catch {}
    if (mode === null) {
      try {
        const row = this.db.query("SELECT tier FROM runs WHERE id = ?").get(runId) as { tier: string } | null;
        mode = row?.tier === "plan" ? "plan" : row?.tier === "auto" ? "auto" : "build";
      } catch {
        mode = "build";
      }
    }
    return { mode, model };
  }

  private loadBlob(ref: string): unknown {
    try {
      const buf = readDbBlob(this.db, ref);
      return decodeTranscriptItem(buf.toString("utf8"));
    } catch {
      return null;
    }
  }

  private isCarriedTranscript(row: LogEvent): boolean {
    const plan = this.db
      .query("SELECT 1 AS x FROM events WHERE run_id = ? AND id < ? AND kind = 'plan.state' LIMIT 1")
      .get(row.run_id, row.id);
    return plan === null;
  }

  private pausedProposalBefore(runId: string, rowId: number): number | null {
    const row = this.db
      .query("SELECT parent_id FROM events WHERE run_id = ? AND id < ? AND kind = 'run.paused' ORDER BY id DESC LIMIT 1")
      .get(runId, rowId) as { parent_id: number | null } | null;
    return row?.parent_id ?? null;
  }

  private pausedEventBefore(runId: string, rowId: number): number | null {
    const row = this.db
      .query("SELECT id FROM events WHERE run_id = ? AND id < ? AND kind = 'run.paused' ORDER BY id DESC LIMIT 1")
      .get(runId, rowId) as { id: number } | null;
    return row?.id ?? null;
  }

  private proposalArgs(proposalEventId: number): { tool: string; args: unknown } | null {
    try {
      const row = this.db
        .query("SELECT kind, payload FROM events WHERE id = ?")
        .get(proposalEventId) as { kind: string; payload: string } | null;
      if (!row || row.kind !== "tool.proposed") return null;
      const parsed: unknown = JSON.parse(row.payload);
      if (typeof parsed !== "object" || parsed === null) return null;
      const rec = parsed as Record<string, unknown>;
      if (typeof rec["tool"] !== "string") return null;
      return { tool: rec["tool"] as string, args: "args" in rec ? rec["args"] : {} };
    } catch {
      return null;
    }
  }

  private firstEventId(runId: string): number {
    const cached = this.firstIds.get(runId);
    if (cached !== undefined) return cached;
    const row = this.db.query("SELECT MIN(id) AS m FROM events WHERE run_id = ?").get(runId) as { m: number | null };
    const first = row.m ?? 0;
    if (first > 0) this.firstIds.set(runId, first);
    return first;
  }

  private pump(sub: Sub): void {
    sub.blocked = true;
    for (;;) {
      if (this.closedFlag || sub.sink.closed) return;
      if (this.pressured(sub)) return;
      const runIds = this.sessions.runIds(sub.sessionId);
      if (runIds.length === 0) return;
      let rows: LogEvent[];
      try {
        rows = this.db
          .query(
            `SELECT id, run_id, parent_id, seq, ts, actor, kind, payload_v, payload, tokens_in, tokens_out, cost_usd FROM events WHERE id > ? AND run_id IN (${placeholders(runIds.length)}) ORDER BY id LIMIT 500`,
          )
          .all(sub.lastSent, ...runIds) as LogEvent[];
      } catch {
        return;
      }
      if (rows.length === 0) {
        sub.blocked = false;
        return;
      }
      for (const row of rows) {
        // The session's control run (id == sessionId) carries session.* bookkeeping,
        // not a turn: it must not fabricate a turn.started.
        if (this.firstEventId(row.run_id) === row.id && row.run_id !== sub.sessionId) {
          const start = this.runMode(row.run_id, sub.sessionId);
          const params = EventParams.parse({
            sessionId: sub.sessionId,
            cursor: row.id - 1,
            at: typeof row.ts === "string" && row.ts.length > 0 ? row.ts : new Date().toISOString(),
            item: { type: "turn.started", turnId: row.run_id, mode: start.mode, model: start.model },
          });
          try {
            sub.sink.send("event", params);
          } catch {
            return;
          }
        }
        sub.lastSent = row.id;
        let items: ReturnType<typeof projectEvents> = [];
        try {
          if (row.kind === "transcript.append" && row.run_id !== sub.sessionId && this.isCarriedTranscript(row)) items = [];
          else items = projectEvents(row, {
            loadBlob: (ref) => this.loadBlob(ref),
            proposalArgs: (id) => this.proposalArgs(id),
            ...optionalRegistry(this.sessions.registry?.(sub.sessionId)),
            pausedProposalBefore: (runId, rowId) => this.pausedProposalBefore(runId, rowId),
            pausedEventBefore: (runId, rowId) => this.pausedEventBefore(runId, rowId),
            pauseAskIdFor: (runId, pauseEventId, proposalId) =>
              askIdAtPause(this.db, runId, pauseEventId) ?? (proposalId !== null ? `p${proposalId}` : `e${pauseEventId}`),
            pausedAskBefore: (runId, rowId) => askIdBeforeRow(this.db, runId, rowId),
          });
        } catch {
          items = [];
        }
        for (const item of items) {
          const params = EventParams.safeParse({
            sessionId: sub.sessionId,
            cursor: row.id,
            at: typeof row.ts === "string" && row.ts.length > 0 ? row.ts : new Date().toISOString(),
            item,
          });
          if (!params.success) continue;
          try {
            sub.sink.send("event", params.data);
          } catch {
            return;
          }
        }
      }
      if (rows.length < 500) {
        sub.blocked = false;
        return;
      }
    }
  }
}
