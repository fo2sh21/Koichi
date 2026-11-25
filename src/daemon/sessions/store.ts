import { randomBytes } from "node:crypto";
import type { GraphExecutorOptions } from "../../graph/engine/types.ts";
import type { SessionResolver } from "../fanout.ts";

export type SessionMode = "plan" | "build" | "auto";

export interface PendingAsk {
  askId: string;
  argHash: string;
  proposalEventId: number;
  kind: string;
}

export interface ActiveTurn {
  runId: string;
  controller: AbortController;
  phase: "running" | "waiting" | "resuming";
  pendingAsk: PendingAsk | null;
  execBase: GraphExecutorOptions;
  settled: Promise<void>;
}

export interface SessionRecord {
  sessionId: string;
  projectRoot: string;
  title?: string;
  mode: SessionMode;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh";
  runIds: string[];
  turn: ActiveTurn | null;
  steerQueue: string[];
  btwNotes: string[];
  turnSeq: number;
  answeredAsks: Set<string>;
}

export interface SessionCreate {
  projectRoot: string;
  title?: string;
  mode: SessionMode;
  model?: string;
  effort?: SessionRecord["effort"];
}

export class SessionStore implements SessionResolver {
  private readonly records = new Map<string, SessionRecord>();

  create(init: SessionCreate): SessionRecord {
    const sessionId = randomBytes(8).toString("hex");
    const rec: SessionRecord = {
      sessionId,
      projectRoot: init.projectRoot,
      ...(init.title !== undefined ? { title: init.title } : {}),
      mode: init.mode,
      ...(init.model !== undefined ? { model: init.model } : {}),
      ...(init.effort !== undefined ? { effort: init.effort } : {}),
      runIds: [],
      turn: null,
      steerQueue: [],
      btwNotes: [],
      turnSeq: 0,
      answeredAsks: new Set(),
    };
    this.records.set(sessionId, rec);
    return rec;
  }

  get(sessionId: string): SessionRecord | null {
    return this.records.get(sessionId) ?? null;
  }

  exists(sessionId: string): boolean {
    return this.records.has(sessionId);
  }

  runIds(sessionId: string): readonly string[] {
    return this.records.get(sessionId)?.runIds ?? [];
  }

  add(sessionId: string, runId: string): void {
    let rec = this.records.get(sessionId);
    if (!rec) {
      rec = {
        sessionId,
        projectRoot: "",
        mode: "build",
        runIds: [],
        turn: null,
        steerQueue: [],
        btwNotes: [],
        turnSeq: 0,
        answeredAsks: new Set(),
      };
      this.records.set(sessionId, rec);
    }
    if (!rec.runIds.includes(runId)) rec.runIds.push(runId);
  }

  remove(sessionId: string, runId: string): void {
    const rec = this.records.get(sessionId);
    if (!rec) return;
    rec.runIds = rec.runIds.filter((id) => id !== runId);
  }

  all(): SessionRecord[] {
    return [...this.records.values()];
  }

  activeTurnCount(): number {
    let n = 0;
    for (const rec of this.records.values()) {
      if (rec.turn !== null) n++;
    }
    return n;
  }
}
