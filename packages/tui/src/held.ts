import type { DaemonClient } from "../../../src/client/types.ts";
import type { HeldAction, HeldAnswer, HeldRespondResult } from "../../../src/protocol/held.ts";
import type { OpenAsk, TuiStore } from "./store.ts";
import type { InputView } from "./views/input.ts";

export const HELD_DETAIL_LINES = 8;
export const HELD_TITLE_CHARS = 200;
const HELD_DETAIL_CHARS = 600;
const ANSWERS_PER_REQUEST = 256;

export type Mark = HeldAnswer["decision"];

export interface HeldHost {
  client: DaemonClient;
  store: TuiStore;
  input: InputView;
  sid(): string | null;
  paint(): void;
  width(): number;
  showFull(ask: OpenAsk): void;
  onKey(): void;
}

export interface HeldViewState {
  calls: HeldAction[];
  marks: Record<string, Mark>;
  selected: number;
  focused: boolean;
  busy: boolean;
  error: string | null;
}

export function detailFits(call: HeldAction): boolean {
  return call.detail.length <= HELD_DETAIL_CHARS && call.detail.split("\n").length <= HELD_DETAIL_LINES;
}

/** The title alone already shows everything the call does. */
function titleTellsAll(call: HeldAction): boolean {
  return call.detail.length < HELD_TITLE_CHARS && !/[\r\n]/.test(call.detail);
}

/** The full view scrolls by line, so a long line is broken up or its end would never be shown. */
function wrap(text: string, width: number): string {
  const size = Math.max(20, width);
  return text
    .split(/\r?\n/)
    .flatMap((line) => line.match(new RegExp(`.{1,${size}}`, "gsu")) ?? [""])
    .join("\n");
}

export class HeldController {
  focused = false;
  private calls: HeldAction[] = [];
  private marks = new Map<string, Mark>();
  private seen = new Set<string>();
  private selectedId: string | null = null;
  private busy = false;
  private error: string | null = null;
  private fetchedRev = 0;
  private fetching = false;
  private epoch = 0;
  private h: HeldHost;

  constructor(h: HeldHost) {
    this.h = h;
  }

  reset(): void {
    this.epoch++;
    this.focused = false;
    this.calls = [];
    this.marks.clear();
    this.seen.clear();
    this.selectedId = null;
    this.busy = false;
    this.fetching = false;
    this.error = null;
    this.fetchedRev = 0;
  }

  viewState(): HeldViewState {
    return {
      calls: this.visible() ? this.calls : [],
      marks: Object.fromEntries(this.marks),
      selected: this.index(),
      focused: this.focused,
      busy: this.busy,
      error: this.error,
    };
  }

  sync(): void {
    const snap = this.h.store.getSnapshot();
    if (snap.turnState === "idle" && snap.heldRev !== this.fetchedRev) void this.refresh();
    if (this.focused && !this.visible()) this.leave();
  }

  key(key: { name: string; ctrl?: boolean; meta?: boolean; shift?: boolean; preventDefault(): void }): boolean {
    if (!this.visible() || key.ctrl || key.meta) return false;
    if (!this.focused) {
      if (key.name !== "tab" || key.shift) return false;
      key.preventDefault();
      this.focused = true;
      this.h.input.node.blur();
      this.look();
      return true;
    }
    if (key.name === "pageup" || key.name === "pagedown" || (key.shift && (key.name === "up" || key.name === "down"))) return false;
    key.preventDefault();
    this.h.onKey();
    if (key.name === "tab" || key.name === "escape") {
      this.leave();
      return true;
    }
    if (this.busy) return true;
    this.error = null;
    const call = this.calls[this.index()]!;
    if (key.name === "up" || key.name === "down") this.move(key.name === "up" ? -1 : 1);
    else if (key.name === "v") this.view(call);
    else if (key.name === "y" || key.name === "n") this.mark(call, key.name === "y" ? "yes" : "no");
    else if (key.name === "a") this.markAll();
    else if (key.name === "return") void this.send();
    return true;
  }

  private visible(): boolean {
    return this.calls.length > 0 && this.h.store.getSnapshot().turnState === "idle";
  }

  private index(): number {
    return Math.max(0, this.calls.findIndex((c) => c.heldId === this.selectedId));
  }

  private leave(): void {
    this.focused = false;
    this.h.input.focus();
  }

  private select(i: number): void {
    this.selectedId = this.calls[i]?.heldId ?? null;
    this.look();
  }

  private move(step: number): void {
    this.select((this.index() + step + this.calls.length) % this.calls.length);
  }

  /** The panel shows a short call whole once it is the selected one. */
  private look(): void {
    const call = this.calls[this.index()];
    if (this.focused && call && detailFits(call)) this.seen.add(call.heldId);
  }

  private view(call: HeldAction): void {
    this.seen.add(call.heldId);
    this.h.showFull({
      askId: call.heldId,
      turnId: call.turnId,
      kind: "tool",
      tool: call.tool,
      title: call.title,
      diffPreview: wrap(`${call.reason}\n\n${call.detail}`, this.h.width() - 6),
    });
  }

  private mark(call: HeldAction, mark: Mark): void {
    if (mark === "yes" && !this.seen.has(call.heldId)) {
      this.error = "press v to read all of it before saying yes";
      return;
    }
    this.marks.set(call.heldId, mark);
    const i = this.index();
    for (let step = 1; step < this.calls.length; step++) {
      const at = (i + step) % this.calls.length;
      if (!this.marks.has(this.calls[at]!.heldId)) return this.select(at);
    }
  }

  private markAll(): void {
    const unread = this.calls.findIndex((c) => !this.seen.has(c.heldId) && !titleTellsAll(c));
    if (unread >= 0) {
      this.select(unread);
      this.error = this.seen.has(this.calls[unread]!.heldId) ? "check this one, then press a again" : "press v to read all of this one, then a again";
      return;
    }
    for (const c of this.calls) this.marks.set(c.heldId, "yes");
  }

  private async send(): Promise<void> {
    const sessionId = this.h.sid();
    const answers = this.calls.flatMap((c): HeldAnswer[] => {
      const decision = this.marks.get(c.heldId);
      return decision ? [{ heldId: c.heldId, argHash: c.argHash, decision }] : [];
    });
    if (answers.length === 0 || sessionId === null) {
      this.error = "mark a call with y or n first";
      return;
    }
    const epoch = this.epoch;
    this.busy = true;
    try {
      const refused: string[] = [];
      for (let i = 0; i < answers.length; i += ANSWERS_PER_REQUEST) {
        const res = await this.h.client.request<HeldRespondResult>("held.respond", { sessionId, answers: answers.slice(i, i + ANSWERS_PER_REQUEST) });
        for (const r of res.results) if (r.outcome !== "accepted") refused.push(`${r.heldId} ${r.outcome.replaceAll("_", " ")}`);
      }
      if (epoch !== this.epoch) return;
      this.marks.clear();
      if (refused.length > 0) this.error = `not taken: ${refused.join(", ")}`;
      await this.refresh();
    } catch (e) {
      if (epoch === this.epoch) this.error = e instanceof Error ? e.message : String(e);
    } finally {
      if (epoch === this.epoch) {
        this.busy = false;
        this.h.paint();
      }
    }
  }

  private async refresh(): Promise<void> {
    const sessionId = this.h.sid();
    if (this.fetching || sessionId === null) return;
    const epoch = this.epoch;
    this.fetching = true;
    const rev = this.h.store.getSnapshot().heldRev;
    this.fetchedRev = rev;
    try {
      const res = await this.h.client.request<{ held?: HeldAction[] }>("held.list", { sessionId });
      if (epoch !== this.epoch) return;
      this.calls = (res.held ?? []).filter((c) => c.state === "waiting");
      const open = new Set(this.calls.map((c) => c.heldId));
      for (const id of this.marks.keys()) if (!open.has(id)) this.marks.delete(id);
      this.look();
    } catch (e) {
      if (epoch === this.epoch) this.error = e instanceof Error ? e.message : String(e);
    } finally {
      if (epoch === this.epoch) {
        this.fetching = false;
        this.sync();
        this.h.paint();
      }
    }
  }
}
