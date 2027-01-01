import type { EventItem } from "../../protocol/events.ts";

export type RunState = "running" | "needs_answer" | "finished" | "stopped" | "failed" | "idle";
export type Decision = "once" | "run" | "session" | "session_grant" | "always" | "deny";

export interface QuestionView {
  askId: string;
  kind: string;
  title: string;
  text: string;
  tool?: string;
  diffPreview?: string;
  reason?: string;
  argHash?: string;
  decisions?: Decision[];
  options?: string[];
}

export interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  turnId: string;
}

interface AskRecord {
  askId: string;
  turnId: string;
  kind: string;
  title: string;
  tool?: string;
  diffPreview?: string;
  reason?: string;
  argHash?: string;
  grantable?: boolean;
  sessionAllowable?: boolean;
  alwaysAllowable?: boolean;
  choices?: string[];
}

function displayText(title: string, second?: string, third?: string): string {
  const parts = [title];
  if (second !== undefined && second.length > 0 && !parts.includes(second)) parts.push(second);
  if (third !== undefined && third.length > 0 && !parts.includes(third)) parts.push(third);
  return parts.join("\n");
}

export function allowedDecisions(ask: {
  kind: string;
  grantable?: boolean;
  sessionAllowable?: boolean;
  alwaysAllowable?: boolean;
}): Decision[] | undefined {
  if (ask.kind === "ask_user") return undefined;
  if (ask.kind === "verification") return ["once", "deny"];
  const out: Decision[] = ["once"];
  if (ask.grantable !== false) out.push("run");
  if (
    ask.alwaysAllowable === true ||
    !(ask.sessionAllowable === false || (ask.sessionAllowable === true && ask.grantable === false))
  ) {
    out.push("session_grant");
  }
  if (ask.sessionAllowable !== false) out.push("session");
  if (ask.alwaysAllowable === true) out.push("always");
  out.push("deny");
  return out;
}

function stringField(item: object, key: string): string | undefined {
  const value = (item as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

const REPLAYED: ReadonlySet<EventItem["type"]> = new Set(["turn.started", "user_message", "assistant_message", "ask.opened", "ask.resolved", "turn.ended"]);

interface RewindMarker {
  turnId: string;
  cutSeq: number;
  cutEventId?: number;
}

interface HistoryEntry {
  item: EventItem;
  cursor?: number;
}

function rewindMarkerOf(item: EventItem): RewindMarker | null {
  if (item.type !== "session.updated") return null;
  const rewound = (item.fields as Record<string, unknown>)["rewound"];
  if (typeof rewound !== "object" || rewound === null) return null;
  const rec = rewound as Record<string, unknown>;
  if (typeof rec["turnId"] !== "string" || typeof rec["cutSeq"] !== "number") return null;
  return {
    turnId: rec["turnId"],
    cutSeq: rec["cutSeq"],
    ...(typeof rec["cutEventId"] === "number" ? { cutEventId: rec["cutEventId"] } : {}),
  };
}

function turnNumberOf(turnId: string): number | null {
  const m = /-t(\d+)$/.exec(turnId) ?? /^t(\d+)$/.exec(turnId);
  return m ? Number(m[1]) : null;
}

function itemTurnId(item: EventItem): string | undefined {
  const turnId = (item as { turnId?: unknown }).turnId;
  return typeof turnId === "string" ? turnId : undefined;
}

function cutByRewind(item: EventItem, cursor: number | undefined, marker: RewindMarker): boolean {
  if (item.type === "command.output") return false;
  const turnId = itemTurnId(item);
  if (turnId === undefined) return false;
  if (turnId === marker.turnId) {
    if (item.type === "turn.started") return true;
    if (marker.cutEventId !== undefined && cursor !== undefined) return cursor >= marker.cutEventId;
    return true;
  }
  const itemTurn = turnNumberOf(turnId);
  const ckptTurn = turnNumberOf(marker.turnId) ?? 0;
  return itemTurn !== null && itemTurn > ckptTurn;
}

export class SessionView {
  turnId: string | undefined;
  turnEnded: "succeeded" | "failed" | "done_unverified" | "interrupted" | "paused" | undefined;
  reason: string | undefined;
  answer: string | undefined;
  lastCursor = 0;
  private readonly openQuestions = new Map<string, AskRecord>();
  private readonly chat: ChatMessage[] = [];
  private readonly cutTurns = new Set<string>();
  private history: HistoryEntry[] = [];

  apply(item: EventItem, cursor?: number): void {
    if (typeof cursor === "number" && cursor > this.lastCursor) this.lastCursor = cursor;
    const marker = rewindMarkerOf(item);
    if (marker !== null) {
      for (const entry of this.history) {
        const turnId = itemTurnId(entry.item);
        if (turnId !== undefined && cutByRewind(entry.item, entry.cursor, marker)) this.cutTurns.add(turnId);
      }
      this.cutTurns.add(marker.turnId);
      this.history = this.history.filter((entry) => !cutByRewind(entry.item, entry.cursor, marker));
      this.reset();
      for (const entry of this.history) this.applyItem(entry.item);
      this.settleRewindReplay();
      return;
    }
    if (REPLAYED.has(item.type)) this.history.push({ item, ...(cursor !== undefined ? { cursor } : {}) });
    this.applyItem(item);
  }

  wasTurnCutByRewind(turnId: string): boolean {
    return this.cutTurns.has(turnId);
  }

  private reset(): void {
    this.turnId = undefined;
    this.turnEnded = undefined;
    this.reason = undefined;
    this.answer = undefined;
    this.openQuestions.clear();
    this.chat.length = 0;
  }

  private settleRewindReplay(): void {
    if (this.turnId === undefined || this.turnEnded !== undefined) return;
    this.turnId = undefined;
    this.reason = undefined;
    this.answer = undefined;
    this.openQuestions.clear();
  }

  private applyItem(item: EventItem): void {
    switch (item.type) {
      case "turn.started":
        this.startTurn(item.turnId);
        break;
      case "user_message":
        this.ensureTurn(item.turnId);
        this.chat.push({ role: "user", text: item.text, turnId: item.turnId });
        break;
      case "assistant_message":
        this.ensureTurn(item.turnId);
        this.answer = item.text;
        this.chat.push({ role: "assistant", text: item.text, turnId: item.turnId });
        break;
      case "ask.opened": {
        if (this.turnId !== item.turnId) this.startTurn(item.turnId);
        const reason = stringField(item, "reason");
        this.openQuestions.set(item.askId, {
          askId: item.askId,
          turnId: item.turnId,
          kind: item.kind,
          title: item.title,
          ...(item.tool !== undefined ? { tool: item.tool } : {}),
          ...(item.diffPreview !== undefined ? { diffPreview: item.diffPreview } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(item.argHash !== undefined ? { argHash: item.argHash } : {}),
          ...(item.grantable !== undefined ? { grantable: item.grantable } : {}),
          ...(item.sessionAllowable !== undefined ? { sessionAllowable: item.sessionAllowable } : {}),
          ...(item.alwaysAllowable !== undefined ? { alwaysAllowable: item.alwaysAllowable } : {}),
          ...(item.choices !== undefined ? { choices: [...item.choices] } : {}),
        });
        break;
      }
      case "ask.resolved": {
        this.openQuestions.delete(item.askId);
        if (this.openQuestions.size === 0 && this.turnEnded === "paused") {
          this.turnEnded = undefined;
          this.reason = undefined;
        }
        break;
      }
      case "turn.ended": {
        if (this.turnId === undefined) this.turnId = item.turnId;
        if (this.turnId !== item.turnId) break;
        this.turnEnded = item.status;
        this.reason = item.status === "succeeded" ? undefined : item.reason;
        if (item.status !== "paused") this.clearQuestionsForTurn(item.turnId);
        break;
      }
      default:
        break;
    }
  }

  private startTurn(turnId: string): void {
    if (this.turnId === turnId) return;
    this.turnId = turnId;
    this.turnEnded = undefined;
    this.reason = undefined;
    this.answer = undefined;
    this.openQuestions.clear();
  }

  private ensureTurn(turnId: string): void {
    if (this.turnId === undefined) this.startTurn(turnId);
    else if (this.turnId !== turnId) this.startTurn(turnId);
  }

  private clearQuestionsForTurn(turnId: string): void {
    for (const [id, ask] of this.openQuestions) {
      if (ask.turnId === turnId) this.openQuestions.delete(id);
    }
  }

  runState(): RunState {
    if (this.turnId === undefined) return "idle";
    if (this.openQuestions.size > 0) return "needs_answer";
    if (this.turnEnded === undefined) return "running";
    if (this.turnEnded === "succeeded" || this.turnEnded === "done_unverified") return "finished";
    if (this.turnEnded === "interrupted") return "stopped";
    if (this.turnEnded === "paused") return "needs_answer";
    return "failed";
  }

  isTurnActive(): boolean {
    return this.turnId !== undefined && (this.turnEnded === undefined || this.turnEnded === "paused");
  }

  questions(): QuestionView[] {
    return [...this.openQuestions.values()].map((ask) => this.publicQuestion(ask));
  }

  question(askId: string): QuestionView | undefined {
    const ask = this.openQuestions.get(askId);
    return ask ? this.publicQuestion(ask) : undefined;
  }

  private publicQuestion(ask: AskRecord): QuestionView {
    const decisions = allowedDecisions(ask);
    return {
      askId: ask.askId,
      kind: ask.kind,
      title: ask.title,
      text: displayText(ask.title, ask.diffPreview, ask.reason),
      ...(ask.tool !== undefined ? { tool: ask.tool } : {}),
      ...(ask.diffPreview !== undefined ? { diffPreview: ask.diffPreview } : {}),
      ...(ask.reason !== undefined ? { reason: ask.reason } : {}),
      ...(ask.argHash !== undefined ? { argHash: ask.argHash } : {}),
      ...(decisions !== undefined ? { decisions } : {}),
      ...(ask.choices !== undefined && ask.choices.length > 0 ? { options: ask.choices } : {}),
    };
  }

  messages(): ChatMessage[] {
    return this.chat;
  }
}

export function foldEvents(events: readonly EventItem[], view: SessionView = new SessionView()): SessionView {
  for (const item of events) view.apply(item);
  return view;
}
