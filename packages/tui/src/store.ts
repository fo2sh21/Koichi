import type { EventItem } from "../../../src/protocol/events.ts";
import type { UserRow, AssistantRow, ReasoningRow, ToolEditInfo, ToolRow, VerifierRow, CompactionRow, CommandOutputRow, ErrorRow, NoteRow, SteerRow, Row, OpenAsk, TurnState, Snapshot, TuiSnapshot } from "./rows.ts";
import { applyReviewToAsk, applyReviewed, proposalIdOfAskId } from "./review.ts";
import { turnEndedRow } from "./turn-ended.ts";
import { safeSkillNoticeText, type SkillChangeNotice } from "./skill-notices.ts";

export type { UserRow, AssistantRow, ReasoningRow, ToolEditInfo, ToolRow, VerifierRow, CompactionRow, CommandOutputRow, ErrorRow, NoteRow, SteerRow, Row, OpenAsk, TurnState, Snapshot, TuiSnapshot } from "./rows.ts";

type LiveStream = "text" | "reasoning" | "tool_output";

interface EventParamsLike {
  sessionId: string;
  cursor: number;
  item: EventItem;
}

interface DeltaParamsLike {
  sessionId: string;
  turnId: string;
  itemId: string;
  stream: string;
  chunk: string;
}

export class TuiStore {
  sessionId: string;
  private lastCursor = -1;
  private rows: Row[] = [];
  private skillNotices: Row[] = [];
  private skillChanges = new Map<string, string>();
  private skillChangeSeq = 0;
  private byItem = new Map<string, Row>();
  private live = new Map<string, { turnId: string; stream: LiveStream; text: string }>();
  private asks = new Map<string, OpenAsk>();
  private heldRev = 0;
  private runningTurnId?: string;
  private mode?: string;
  private model?: string;
  private title?: string;
  private effort?: string;
  private projectRoot?: string;
  private costUsd?: number;
  private pending: string | null = null;
  private listeners = new Set<() => void>();

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  resetSession(sessionId: string): void {
    this.sessionId = sessionId;
    this.lastCursor = -1;
    this.rows = [];
    this.skillNotices = [];
    this.skillChanges.clear();
    this.byItem = new Map();
    this.live = new Map();
    this.asks = new Map();
    this.heldRev = 0;
    this.runningTurnId = undefined;
    this.pending = null;
    this.title = undefined;
    this.effort = undefined;
    this.costUsd = undefined;
    this.emit();
  }

  resetDraft(projectRoot: string): void {
    this.sessionId = "";
    this.lastCursor = -1;
    this.rows = [];
    this.skillNotices = [];
    this.skillChanges.clear();
    this.byItem = new Map();
    this.live = new Map();
    this.asks = new Map();
    this.heldRev = 0;
    this.runningTurnId = undefined;
    this.pending = null;
    this.title = undefined;
    this.costUsd = undefined;
    this.projectRoot = projectRoot;
    this.emit();
  }

  addPending(text: string): void {
    this.pending = text;
    this.emit();
  }

  clearPending(): void {
    if (this.pending === null) return;
    this.pending = null;
    this.emit();
  }

  getSnapshot(): TuiSnapshot {
    return {
      rows: [...this.skillNotices, ...this.rows, ...this.pendingRows(), ...this.liveRows()],
      asks: [...this.asks.values()],
      heldRev: this.heldRev,
      turnState: this.asks.size > 0 ? "waiting" : this.runningTurnId !== undefined ? "running" : this.pending !== null ? "starting" : "idle",
      ...(this.runningTurnId !== undefined ? { runningTurnId: this.runningTurnId } : {}),
      ...(this.mode !== undefined ? { mode: this.mode } : {}),
      ...(this.model !== undefined ? { model: this.model } : {}),
      ...(this.title !== undefined ? { title: this.title } : {}),
      ...(this.effort !== undefined ? { effort: this.effort } : {}),
      ...(this.projectRoot !== undefined ? { projectRoot: this.projectRoot } : {}),
      ...(this.costUsd !== undefined ? { costUsd: this.costUsd } : {}),
    };
  }

  setSession(session: { mode?: string; model?: string; title?: string; effort?: string; projectRoot?: string; costUsd?: number }): void {
    if (session.mode !== undefined) this.mode = session.mode;
    if (session.model !== undefined) this.model = session.model;
    if (session.title !== undefined) this.title = session.title;
    if (session.effort !== undefined) this.effort = session.effort;
    if (session.projectRoot !== undefined) this.projectRoot = session.projectRoot;
    if (session.costUsd !== undefined) this.costUsd = session.costUsd;
    this.emit();
  }

  pushError(message: string): void {
    this.rows.push({ kind: "error", key: `local-error-${this.rows.length}`, message });
    this.emit();
  }

  pushNote(text: string): void {
    this.rows.push({ kind: "command-output", key: `local-note-${this.rows.length}`, name: "note", text });
    this.emit();
  }

  setSkillNotices(rows: Row[], changes: readonly SkillChangeNotice[] = []): void {
    let appended = false;
    for (const notice of changes) {
      if (!notice.members.some((member) => this.skillChanges.get(member.name) !== member.id)) continue;
      for (const member of notice.members) this.skillChanges.set(member.name, member.id);
      this.rows.push({ ...notice.row, key: `skill-change-${++this.skillChangeSeq}` });
      appended = true;
    }
    const same =
      rows.length === this.skillNotices.length &&
      rows.every((row, i) => {
        const old = this.skillNotices[i]!;
        return old.kind === row.kind && old.key === row.key && JSON.stringify(old) === JSON.stringify(row);
      });
    if (same && !appended) return;
    if (!same) this.skillNotices = rows;
    this.emit();
  }

  applyNotification(method: string, params: Record<string, unknown>): void {
    if (method === "event") {
      this.applyEvent(params as unknown as EventParamsLike);
      return;
    }
    if (method === "delta") {
      this.applyDelta(params as unknown as DeltaParamsLike);
    }
  }

  applyEvent(params: EventParamsLike): void {
    if (params.sessionId !== this.sessionId) return;
    if (params.cursor <= this.lastCursor) return;
    this.lastCursor = params.cursor;
    const item = params.item;
    const key = `ev-${params.cursor}`;
    switch (item.type) {
      case "turn.started":
        this.runningTurnId = item.turnId;
        this.mode = item.mode;
        if (item.model !== "unknown") this.model = item.model;
        break;
      case "turn.ended":
        if (this.runningTurnId === item.turnId) this.runningTurnId = undefined;
        if (this.heldRev > 0) this.heldRev++;
        if (this.pending !== null) {
          this.rows.push({ kind: "user", key: `${key}-u`, turnId: item.turnId, text: this.pending });
          this.pending = null;
        }
        this.dropLive(item.turnId);
        if (item.status !== "paused") this.settleTurnTools(item.turnId);
        for (const [id, ask] of this.asks) {
          if (ask.turnId === item.turnId) this.asks.delete(id);
        }
        const endRow = turnEndedRow(key, item);
        if (endRow !== null) this.rows.push(endRow);
        break;
      case "user_message":
        this.pending = null;
        this.rows.push({ kind: "user", key, turnId: item.turnId, text: item.text });
        break;
      case "assistant_message":
        this.dropLive(item.turnId, "text");
        this.upsertTextRow(key, item.turnId, item.itemId, "assistant", item.text);
        break;
      case "reasoning":
        this.dropLive(item.turnId, "reasoning");
        this.upsertTextRow(key, item.turnId, item.itemId, "reasoning", item.text);
        break;
      case "tool_call":
        this.upsertToolCall(key, item.turnId, item.itemId, item.tool, item.title);
        break;
      case "tool_result":
        this.dropLive(item.turnId, "tool_output");
        this.upsertToolResult(key, item.turnId, item.itemId, item.tool, item.status, item.summary, item.output, item.exitCode, item.edit);
        break;
      case "tool.reviewed":
        applyReviewed(this.byItem, this.asks, item);
        break;
      case "ask.opened":
        this.asks.set(item.askId, {
          askId: item.askId,
          turnId: item.turnId,
          kind: item.kind,
          ...(item.tool !== undefined ? { tool: item.tool } : {}),
          title: item.title,
          ...(item.argHash !== undefined ? { argHash: item.argHash } : {}),
          ...(item.diffPreview !== undefined ? { diffPreview: item.diffPreview } : {}),
          ...(item.choices !== undefined ? { choices: [...item.choices] } : {}),
          ...(item.grantable !== undefined ? { grantable: item.grantable } : {}),
          ...(item.sessionAllowable !== undefined ? { sessionAllowable: item.sessionAllowable } : {}),
          ...(item.alwaysAllowable !== undefined ? { alwaysAllowable: item.alwaysAllowable } : {}),
        });
        applyReviewToAsk(this.byItem, this.asks, item.askId);
        break;
      case "ask.resolved": {
        const ask = this.asks.get(item.askId);
        this.asks.delete(item.askId);
        if (ask?.kind === "ask_user") this.settleAskUser(ask.turnId);
        if (item.decision === "denied") {
          const toolId = proposalIdOfAskId(item.askId);
          if (toolId !== null) this.settleTool(toolId, "denied", item.reason);
        }
        break;
      }
      case "action.held":
        this.heldRev++;
        this.settleTool(item.itemId, "held");
        break;
      case "held.answered":
        this.heldRev++;
        break;
      case "verifier":
        this.rows.push({ kind: "verifier", key, turnId: item.turnId, passed: item.passed, detail: item.detail });
        break;
      case "compaction":
        this.rows.push({ kind: "compaction", key, turnId: item.turnId, before: item.before, after: item.after });
        break;
      case "skill.opened":
        this.rows.push({ kind: "note", key, text: `Skill opened: ${safeSkillNoticeText(item.name)} (by ${item.who})` });
        break;
      case "session.updated": {
        const fields = item.fields as Record<string, unknown>;
        if (typeof fields["mode"] === "string") this.mode = fields["mode"] as string;
        if (typeof fields["model"] === "string") this.model = fields["model"] as string;
        break;
      }
      case "mode.changed":
        this.mode = item.mode;
        break;
      case "model.changed":
        this.model = item.model;
        break;
      case "steer.queued":
        this.rows.push({ kind: "steer", key, text: item.text });
        break;
      case "command.output":
        this.rows.push({
          kind: "command-output",
          key,
          name: item.name,
          text: item.text,
          ...(item.turnId !== undefined ? { turnId: item.turnId } : {}),
        });
        break;
      case "error":
        this.rows.push({ kind: "error", key, message: item.message });
        break;
    }
    this.emit();
  }

  applyDelta(params: DeltaParamsLike): void {
    if (params.sessionId !== this.sessionId) return;
    if (params.chunk.length === 0) return;
    if (params.stream !== "text" && params.stream !== "reasoning" && params.stream !== "tool_output") return;
    const k = `${params.turnId}:${params.stream}`;
    const cur = this.live.get(k);
    this.live.set(k, { turnId: params.turnId, stream: params.stream, text: (cur?.text ?? "") + params.chunk });
    this.emit();
  }

  private pendingRows(): Row[] {
    if (this.pending === null) return [];
    return [{ kind: "user", key: "pending-user", turnId: "", text: this.pending, pending: true }];
  }

  private settleTool(itemId: string, status: string, deniedReason?: string): void {
    const row = this.rows.find((r) => r.kind === "tool" && r.itemId === itemId);
    if (row && row.kind === "tool" && row.status === undefined) {
      row.status = status;
      if (deniedReason !== undefined && deniedReason.length > 0) row.deniedReason = deniedReason;
    }
  }

  private settleTurnTools(turnId: string): void {
    for (const row of this.rows) {
      if (row.kind === "tool" && row.turnId === turnId && row.status === undefined) row.status = "not run";
    }
  }

  private settleAskUser(turnId: string): void {
    for (let i = this.rows.length - 1; i >= 0; i--) {
      const row = this.rows[i]!;
      if (row.kind === "tool" && row.tool === "ask_user" && row.turnId === turnId && row.status === undefined) {
        row.status = "ok";
        row.summary = "answered";
        return;
      }
    }
  }

  private dropLive(turnId: string, stream?: LiveStream): void {
    for (const [k, v] of this.live) {
      if (v.turnId === turnId && (stream === undefined || v.stream === stream)) this.live.delete(k);
    }
  }

  private liveRows(): Row[] {
    const out: Row[] = [];
    for (const [k, v] of this.live) {
      const key = `live-${k}`;
      if (v.stream === "text") out.push({ kind: "assistant", key, itemId: key, turnId: v.turnId, text: v.text, live: true });
      else if (v.stream === "reasoning") out.push({ kind: "reasoning", key, itemId: key, turnId: v.turnId, text: v.text, live: true });
      else out.push({ kind: "tool", key, itemId: key, turnId: v.turnId, tool: "output", title: "", liveOutput: v.text });
    }
    return out;
  }

  private upsertTextRow(key: string, turnId: string, itemId: string, kind: "assistant" | "reasoning", text: string): void {
    const existing = this.byItem.get(itemId);
    if (existing !== undefined && existing.kind === kind) {
      existing.text = text;
      existing.live = false;
      return;
    }
    const row: AssistantRow | ReasoningRow =
      kind === "assistant"
        ? { kind, key, itemId, turnId, text, live: false }
        : { kind, key, itemId, turnId, text, live: false };
    if (existing !== undefined) {
      this.replaceRowKind(itemId, row);
      return;
    }
    this.rows.push(row);
    this.byItem.set(itemId, row);
  }

  private upsertToolCall(key: string, turnId: string, itemId: string, tool: string, title: string): void {
    const existing = this.byItem.get(itemId);
    if (existing !== undefined && existing.kind === "tool") {
      existing.tool = tool;
      existing.title = title;
      return;
    }
    const row: ToolRow = { kind: "tool", key, itemId, turnId, tool, title };
    if (existing !== undefined) {
      this.replaceRowKind(itemId, row);
      return;
    }
    this.rows.push(row);
    this.byItem.set(itemId, row);
  }

  private upsertToolResult(
    key: string,
    turnId: string,
    itemId: string,
    tool: string,
    status: string,
    summary: string,
    output: string | undefined,
    exitCode: number | undefined,
    edit: ToolEditInfo | undefined,
  ): void {
    const existing = this.byItem.get(itemId);
    if (existing !== undefined && existing.kind === "tool") {
      existing.status = status;
      existing.summary = summary;
      existing.output = output;
      existing.liveOutput = undefined;
      existing.exitCode = exitCode;
      existing.edit = edit;
      return;
    }
    const row: ToolRow = {
      kind: "tool",
      key,
      itemId,
      turnId,
      tool,
      title: "",
      status,
      summary,
      output,
      exitCode,
      edit,
    };
    if (existing !== undefined) {
      this.replaceRowKind(itemId, row);
      return;
    }
    this.rows.push(row);
    this.byItem.set(itemId, row);
  }

  private replaceRowKind(itemId: string, row: Row): void {
    const existing = this.byItem.get(itemId);
    if (existing === undefined) {
      this.rows.push(row);
      this.byItem.set(itemId, row);
      return;
    }
    const idx = this.rows.indexOf(existing);
    if (idx >= 0) this.rows[idx] = row;
    else this.rows.push(row);
    this.byItem.set(itemId, row);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }
}
