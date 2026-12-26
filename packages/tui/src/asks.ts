import type { DaemonClient } from "../../../src/client/types.ts";
import { respond } from "../../../src/client/helpers.ts";
import type { OpenAsk, TuiStore } from "./store.ts";
import { isDiffTruncated, isReasonTruncated } from "./review.ts";
import type { InputView } from "./views/input.ts";

export type Decision = "once" | "run" | "session_grant" | "session" | "always" | "deny";

export interface AskChoice {
  key: string;
  label: string;
  decision: Decision;
}

export function askChoices(ask: OpenAsk): AskChoice[] {
  if (ask.kind === "verification") {
    return [
      { key: "1", label: "Accept the unverified result", decision: "once" },
      { key: "3", label: "Reject it", decision: "deny" },
    ];
  }
  return [
    { key: "1", label: "Allow once", decision: "once" },
    ...(ask.grantable === false ? [] : [{ key: "2", label: "Allow for the rest of this turn", decision: "run" as const }]),
    ...(ask.alwaysAllowable === true || !(ask.sessionAllowable === false || (ask.sessionAllowable === true && ask.grantable === false)) ? [{ key: "5", label: "Allow for the rest of this session", decision: "session_grant" as const }] : []),
    ...(ask.sessionAllowable === false ? [] : [{ key: "4", label: "Allow this exact call for the session", decision: "session" as const }]),
    ...(ask.alwaysAllowable === true ? [{ key: "6", label: "Always allow this tool", decision: "always" as const }] : []),
    { key: "3", label: "Deny", decision: "deny" },
  ];
}

export function isUserAsk(ask: OpenAsk): boolean {
  return ask.kind === "ask_user" || ask.argHash === undefined;
}

function choiceForText(ask: OpenAsk, text: string): AskChoice | undefined {
  if (ask.kind === "verification" || isUserAsk(ask)) return undefined;
  const choices = askChoices(ask);
  const direct = choices.find((c) => c.key === text);
  if (direct !== undefined) return direct;
  if (text === "y") return choices[0];
  return undefined;
}

export interface AskHost {
  client: DaemonClient;
  store: TuiStore;
  input: InputView;
  sid(): string;
  paint(): void;
  showFull?(ask: OpenAsk): void;
}

export interface AskViewState {
  denyMode: boolean;
  selected: number;
  error: string | null;
  busy: boolean;
  typing: boolean;
  armed: boolean;
  confirmPending: boolean;
  needsView: boolean;
}

export class AskController {
  private denyFor: string | null = null;
  private selected = 0;
  private error: { askId: string; message: string } | null = null;
  private busy: string | null = null;
  private focusedAsk: string | null = null;
  private enterArmedFor: string | null = null;
  private armRequiredFor: string | null = null;
  private lastEditorKeyAt = 0;
  private viewedFull = new Set<string>();

  private h: AskHost;

  constructor(h: AskHost) {
    this.h = h;
  }

  current(): OpenAsk | undefined {
    return this.h.store.getSnapshot().asks[0];
  }

  reset(): void {
    this.denyFor = null;
    this.selected = 0;
    this.error = null;
    this.busy = null;
    this.focusedAsk = null;
    this.enterArmedFor = null;
    this.armRequiredFor = null;
    this.viewedFull.clear();
  }

  /** Keys pressed elsewhere must not answer an ask that opens under them. */
  noteKey(): void {
    this.lastEditorKeyAt = Date.now();
  }

  needsFullView(ask: OpenAsk): boolean {
    return isReasonTruncated(ask.reviewReason) || isDiffTruncated(ask.diffPreview);
  }

  denyMode(): boolean {
    const ask = this.current();
    return this.denyFor !== null && ask !== undefined && ask.askId === this.denyFor;
  }

  mode(): "prompt" | "reply" | "blocked" {
    const ask = this.current();
    if (this.denyMode() || (ask !== undefined && isUserAsk(ask))) return "reply";
    return ask === undefined ? "prompt" : "blocked";
  }

  viewState(): AskViewState {
    const ask = this.current();
    return {
      denyMode: this.denyMode(),
      selected: this.selected,
      error: ask && this.error?.askId === ask.askId ? this.error.message : null,
      busy: ask !== undefined && this.busy === ask.askId,
      typing: this.h.input.node.focused,
      armed: ask !== undefined && this.enterArmedFor === ask.askId,
      confirmPending: ask !== undefined && this.armRequiredFor === ask.askId && this.enterArmedFor !== ask.askId,
      needsView: ask !== undefined && this.needsFullView(ask) && !this.viewedFull.has(ask.askId),
    };
  }

  syncFocus(): void {
    const ask = this.current();
    if (this.denyFor !== null && (ask === undefined || ask.askId !== this.denyFor)) this.denyFor = null;
    if (ask && !isUserAsk(ask) && !this.denyMode()) {
      if (this.focusedAsk !== ask.askId) {
        this.focusedAsk = ask.askId;
        this.selected = 0;
        this.enterArmedFor = null;
        const typing = this.h.input.node.plainText.trim().length > 0 || Date.now() - this.lastEditorKeyAt < 1000;
        this.armRequiredFor = typing ? ask.askId : null;
        this.h.input.node.blur();
      }
      return;
    }
    if (this.focusedAsk !== null) {
      this.focusedAsk = null;
      this.enterArmedFor = null;
      this.h.input.focus();
    }
  }

  submit(text: string): boolean {
    const trimmed = text.trim();
    const ask = this.current();
    if (!ask) return false;
    if (this.denyMode()) {
      const match = choiceForText(ask, trimmed);
      this.denyFor = null;
      this.h.input.clear();
      if (match !== undefined) void this.answer(ask, "deny");
      else void this.answer(ask, "deny", trimmed);
      return true;
    }
    if (isUserAsk(ask)) {
      if (trimmed.length === 0) return true;
      this.h.input.clear();
      void this.answerUser(ask, trimmed);
      return true;
    }
    if (trimmed.length === 0 || ask.kind === "verification") return true;
    const match = choiceForText(ask, trimmed);
    this.h.input.clear();
    if (match !== undefined) void this.answer(ask, match.decision);
    else void this.answer(ask, "deny", trimmed);
    return true;
  }

  escape(): boolean {
    if (!this.denyMode()) return false;
    const ask = this.current();
    this.denyFor = null;
    this.h.input.clear();
    if (ask) void this.answer(ask, "deny");
    return true;
  }

  key(key: { name: string; ctrl?: boolean; meta?: boolean; shift?: boolean; preventDefault(): void }): boolean {
    if (this.h.input.node.focused) this.lastEditorKeyAt = Date.now();
    const ask = this.current();
    if (!ask || this.denyMode()) return false;
    if (key.name === "pageup" || key.name === "pagedown") return false;
    if (key.shift === true && (key.name === "up" || key.name === "down")) return false;
    if (isUserAsk(ask)) {
      if (key.ctrl || key.meta) return false;
      if (this.h.input.node.focused && this.h.input.node.plainText.length > 0) return false;
      const n = Number(key.name);
      const choice = Number.isInteger(n) && n >= 1 && n <= 9 ? ask.choices?.[n - 1] : undefined;
      if (choice === undefined) return false;
      key.preventDefault();
      void this.answerUser(ask, choice);
      return true;
    }
    if (key.name === "tab" && ask.kind !== "verification") {
      key.preventDefault();
      this.enterArmedFor = ask.askId;
      if (this.h.input.node.focused) this.h.input.node.blur();
      else this.h.input.focus();
      this.h.paint();
      return true;
    }
    if (this.h.input.node.focused || key.ctrl || key.meta) return false;
    const choices = askChoices(ask);
    const armed = this.armRequiredFor !== ask.askId || this.enterArmedFor === ask.askId;
    if (key.name === "v" && (ask.reviewReason !== undefined || ask.diffPreview)) {
      key.preventDefault();
      this.viewedFull.add(ask.askId);
      this.h.showFull?.(ask);
      this.h.paint();
      return true;
    }
    if (key.name === "up" || key.name === "down") {
      key.preventDefault();
      this.enterArmedFor = ask.askId;
      this.selected = (this.selected + (key.name === "up" ? -1 : 1) + choices.length) % choices.length;
      this.h.paint();
      return true;
    }
    if (key.name === "return") {
      if (!armed) {
        this.enterArmedFor = ask.askId;
        key.preventDefault();
        this.h.paint();
        return true;
      }
      key.preventDefault();
      const choice = choices[Math.min(this.selected, choices.length - 1)]!;
      void this.answer(ask, choice.decision);
      return true;
    }
    if ((key.name === "n" || key.name === "d") && ask.kind !== "verification") {
      if (!armed) {
        this.enterArmedFor = ask.askId;
        key.preventDefault();
        this.h.paint();
        return true;
      }
      key.preventDefault();
      this.denyFor = ask.askId;
      this.h.input.clear();
      this.h.input.focus();
      this.h.paint();
      return true;
    }
    const byKey = key.name === "y" && ask.kind !== "verification" ? choices[0] : choices.find((c) => c.key === key.name);
    if (byKey === undefined) return true;
    if (!armed) {
      this.enterArmedFor = ask.askId;
      key.preventDefault();
      this.h.paint();
      return true;
    }
    key.preventDefault();
    void this.answer(ask, byKey.decision);
    return true;
  }

  async answer(ask: OpenAsk, decision: Decision, reason?: string): Promise<void> {
    if (ask.argHash === undefined || this.busy === ask.askId) return;
    if (decision !== "deny" && this.needsFullView(ask) && !this.viewedFull.has(ask.askId)) {
      this.error = { askId: ask.askId, message: "full text not viewed: press v to view before approving" };
      this.h.paint();
      return;
    }
    this.busy = ask.askId;
    this.error = null;
    this.h.paint();
    try {
      const res = await respond(this.h.client, {
        sessionId: this.h.sid(),
        askId: ask.askId,
        argHash: ask.argHash,
        decision,
        ...(reason !== undefined && reason.length > 0 ? { reason } : {}),
      });
      if (res.accepted !== true) this.error = { askId: ask.askId, message: `not accepted (${res.outcome ?? "unknown"}); press a choice again or esc to interrupt` };
    } catch (e) {
      this.error = { askId: ask.askId, message: `${e instanceof Error ? e.message : String(e)}; pick another choice` };
    } finally {
      if (this.busy === ask.askId) this.busy = null;
      this.h.paint();
    }
  }

  async answerUser(ask: OpenAsk, text: string): Promise<void> {
    if (this.busy === ask.askId) return;
    this.busy = ask.askId;
    this.error = null;
    try {
      const res = await this.h.client.request<{ accepted: boolean; outcome?: string }>("askUser.respond", {
        sessionId: this.h.sid(),
        askId: ask.askId,
        answer: text,
      });
      if (res.accepted !== true) this.error = { askId: ask.askId, message: `answer not accepted (${res.outcome ?? "unknown"})` };
    } catch (e) {
      this.error = { askId: ask.askId, message: e instanceof Error ? e.message : String(e) };
    } finally {
      if (this.busy === ask.askId) this.busy = null;
      this.h.paint();
    }
  }
}
