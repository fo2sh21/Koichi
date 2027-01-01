import type { EventItem } from "../../protocol/events.ts";

export type RunState = "running" | "needs_answer" | "finished" | "stopped" | "failed" | "idle";
export type Checks = "passed" | "not_verified" | "failed";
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

export interface HeldView {
  heldId: string;
  title: string;
  text: string;
  tool: string;
  reason: string;
  argHash: string;
  humanOnly: boolean;
  irreversible?: boolean;
  recheck?: boolean;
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

export class SessionView {
  turnId: string | undefined;
  turnEnded: "succeeded" | "failed" | "done_unverified" | "interrupted" | "paused" | undefined;
  answer: string | undefined;
  checks: Checks | undefined;
  lastCursor = 0;
  private readonly openQuestions = new Map<string, AskRecord>();
  private readonly openHeld = new Map<string, HeldView>();
  private readonly chat: ChatMessage[] = [];

  apply(item: EventItem, cursor?: number): void {
    if (typeof cursor === "number" && cursor > this.lastCursor) this.lastCursor = cursor;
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
        if (this.openQuestions.size === 0 && this.turnEnded === "paused") this.turnEnded = undefined;
        break;
      }
      case "action.held": {
        if (this.turnId === undefined) this.turnId = item.turnId;
        this.openHeld.set(item.heldId, {
          heldId: item.heldId,
          title: item.title,
          text: displayText(item.title, item.reason),
          tool: item.tool,
          reason: item.reason,
          argHash: item.argHash,
          humanOnly: item.humanOnly,
          ...(item.irreversible === true ? { irreversible: true } : {}),
          ...(item.recheck === true ? { recheck: true } : {}),
        });
        break;
      }
      case "held.answered":
        this.openHeld.delete(item.heldId);
        break;
      case "verifier":
        if (this.turnId === undefined || this.turnId === item.turnId) {
          this.checks = item.passed ? "passed" : "failed";
        }
        break;
      case "turn.ended": {
        if (this.turnId === undefined) this.turnId = item.turnId;
        if (this.turnId !== item.turnId) break;
        this.turnEnded = item.status;
        if (item.status === "succeeded") this.checks = "passed";
        else if (item.status === "done_unverified") this.checks = "not_verified";
        else if (item.status === "failed") this.checks = "failed";
        else if (item.status === "interrupted") this.checks = undefined;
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
    this.answer = undefined;
    this.checks = undefined;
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
    if (this.openQuestions.size > 0 || this.openHeld.size > 0) return "needs_answer";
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

  held(): HeldView[] {
    return [...this.openHeld.values()].map((h) => ({ ...h }));
  }

  heldAction(heldId: string): HeldView | undefined {
    const h = this.openHeld.get(heldId);
    return h ? { ...h } : undefined;
  }

  messages(): ChatMessage[] {
    return this.chat;
  }
}

export function foldEvents(events: readonly EventItem[], view: SessionView = new SessionView()): SessionView {
  for (const item of events) view.apply(item);
  return view;
}
