import type { EventItem } from "../../../src/protocol/events.ts";

export interface UserRow {
  kind: "user";
  key: string;
  turnId: string;
  text: string;
}

export interface AssistantRow {
  kind: "assistant";
  key: string;
  itemId: string;
  turnId: string;
  text: string;
  live: boolean;
}

export interface ReasoningRow {
  kind: "reasoning";
  key: string;
  itemId: string;
  turnId: string;
  text: string;
  live: boolean;
}

export interface ToolEditInfo {
  path: string;
  added: number;
  removed: number;
}

export interface ToolRow {
  kind: "tool";
  key: string;
  itemId: string;
  turnId: string;
  tool: string;
  title: string;
  status?: string;
  summary?: string;
  output?: string;
  liveOutput?: string;
  exitCode?: number;
  edit?: ToolEditInfo;
}

export interface VerifierRow {
  kind: "verifier";
  key: string;
  turnId: string;
  passed: boolean;
  detail: string;
}

export interface CompactionRow {
  kind: "compaction";
  key: string;
  turnId: string;
  before: number;
  after: number;
}

export interface CommandOutputRow {
  kind: "command-output";
  key: string;
  name: string;
  text: string;
  turnId?: string;
}

export interface ErrorRow {
  kind: "error";
  key: string;
  message: string;
}

export interface SteerRow {
  kind: "steer";
  key: string;
  text: string;
}

export type Row =
  | UserRow
  | AssistantRow
  | ReasoningRow
  | ToolRow
  | VerifierRow
  | CompactionRow
  | CommandOutputRow
  | ErrorRow
  | SteerRow;

export interface OpenAsk {
  askId: string;
  turnId: string;
  kind: string;
  tool?: string;
  title: string;
  argHash?: string;
  diffPreview?: string;
  choices?: string[];
}

export type TurnState = "idle" | "running" | "waiting";

export type Snapshot = TuiSnapshot;

export interface TuiSnapshot {
  rows: Row[];
  asks: OpenAsk[];
  turnState: TurnState;
  runningTurnId?: string;
  mode?: string;
  model?: string;
  title?: string;
}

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
  readonly sessionId: string;
  private lastCursor = -1;
  private rows: Row[] = [];
  private byItem = new Map<string, Row>();
  private asks = new Map<string, OpenAsk>();
  private runningTurnId?: string;
  private mode?: string;
  private model?: string;
  private title?: string;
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

  getSnapshot(): TuiSnapshot {
    return {
      rows: [...this.rows],
      asks: [...this.asks.values()],
      turnState: this.asks.size > 0 ? "waiting" : this.runningTurnId !== undefined ? "running" : "idle",
      ...(this.runningTurnId !== undefined ? { runningTurnId: this.runningTurnId } : {}),
      ...(this.mode !== undefined ? { mode: this.mode } : {}),
      ...(this.model !== undefined ? { model: this.model } : {}),
      ...(this.title !== undefined ? { title: this.title } : {}),
    };
  }

  setSession(session: { mode?: string; model?: string; title?: string }): void {
    if (session.mode !== undefined) this.mode = session.mode;
    if (session.model !== undefined) this.model = session.model;
    if (session.title !== undefined) this.title = session.title;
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
        this.model = item.model;
        break;
      case "turn.ended":
        if (this.runningTurnId === item.turnId) this.runningTurnId = undefined;
        for (const [id, ask] of this.asks) {
          if (ask.turnId === item.turnId) this.asks.delete(id);
        }
        break;
      case "user_message":
        this.rows.push({ kind: "user", key, turnId: item.turnId, text: item.text });
        break;
      case "assistant_message":
        this.upsertTextRow(key, item.turnId, item.itemId, "assistant", item.text);
        break;
      case "reasoning":
        this.upsertTextRow(key, item.turnId, item.itemId, "reasoning", item.text);
        break;
      case "tool_call":
        this.upsertToolCall(key, item.turnId, item.itemId, item.tool, item.title);
        break;
      case "tool_result":
        this.upsertToolResult(key, item.turnId, item.itemId, item.tool, item.status, item.summary, item.output, item.exitCode, item.edit);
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
        });
        break;
      case "ask.resolved":
        this.asks.delete(item.askId);
        break;
      case "verifier":
        this.rows.push({ kind: "verifier", key, turnId: item.turnId, passed: item.passed, detail: item.detail });
        break;
      case "compaction":
        this.rows.push({ kind: "compaction", key, turnId: item.turnId, before: item.before, after: item.after });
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
    const existing = this.byItem.get(params.itemId);
    if (params.stream === "text") {
      if (existing !== undefined && existing.kind === "assistant") {
        existing.text += params.chunk;
      } else if (existing === undefined) {
        const row: AssistantRow = {
          kind: "assistant",
          key: `live-${params.itemId}`,
          itemId: params.itemId,
          turnId: params.turnId,
          text: params.chunk,
          live: true,
        };
        this.rows.push(row);
        this.byItem.set(params.itemId, row);
      } else {
        this.replaceRowKind(params.itemId, {
          kind: "assistant",
          key: `live-${params.itemId}`,
          itemId: params.itemId,
          turnId: params.turnId,
          text: params.chunk,
          live: true,
        });
      }
    } else if (params.stream === "reasoning") {
      if (existing !== undefined && existing.kind === "reasoning") {
        existing.text += params.chunk;
      } else if (existing === undefined) {
        const row: ReasoningRow = {
          kind: "reasoning",
          key: `live-${params.itemId}`,
          itemId: params.itemId,
          turnId: params.turnId,
          text: params.chunk,
          live: true,
        };
        this.rows.push(row);
        this.byItem.set(params.itemId, row);
      } else {
        this.replaceRowKind(params.itemId, {
          kind: "reasoning",
          key: `live-${params.itemId}`,
          itemId: params.itemId,
          turnId: params.turnId,
          text: params.chunk,
          live: true,
        });
      }
    } else if (params.stream === "tool_output") {
      if (existing !== undefined && existing.kind === "tool") {
        existing.liveOutput = (existing.liveOutput ?? "") + params.chunk;
      } else if (existing === undefined) {
        const row: ToolRow = {
          kind: "tool",
          key: `live-${params.itemId}`,
          itemId: params.itemId,
          turnId: params.turnId,
          tool: "",
          title: "",
          liveOutput: params.chunk,
        };
        this.rows.push(row);
        this.byItem.set(params.itemId, row);
      } else {
        this.replaceRowKind(params.itemId, {
          kind: "tool",
          key: `live-${params.itemId}`,
          itemId: params.itemId,
          turnId: params.turnId,
          tool: "",
          title: "",
          liveOutput: params.chunk,
        });
      }
    }
    this.emit();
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
