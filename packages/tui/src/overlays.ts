import { BoxRenderable } from "@opentui/core";
import type { KeyEvent, PasteEvent, RenderContext, TextareaRenderable } from "@opentui/core";
import type { DaemonClient } from "../../../src/client/types.ts";
import type { OpenAsk, Row } from "./rows.ts";
import { PromptHistory } from "./editor/history.ts";
import { PasteStore, cleanPastedBytes } from "./editor/pastes.ts";
import { LOCAL_COMMANDS } from "./palette.ts";
import { HistorySearch } from "./historysearch.ts";
import { CompletionHost } from "./completion.ts";
import { DiffViewer, type DiffSource } from "./diffviewer.ts";
import type { DiffFileInput } from "./diff.ts";
import { DARK_THEME, type Theme } from "./theme.ts";
import { SessionPicker, type PickerSession } from "./views/picker.ts";
import { createHelp, type HelpView } from "./views/palette.ts";
import { createPicker, type PickerView } from "./views/picker.ts";
import { createDiffOverlay, type DiffOverlayView } from "./views/diff.ts";
import { createAskFullOverlay, AskFullView, type AskFullOverlayView } from "./views/askfull.ts";
import { createHistorySearch, type HistorySearchView } from "./views/history.ts";
import { ListPicker } from "./listpicker.ts";
import { createListPicker, type ListPickerView } from "./views/listpicker.ts";

export type PromptMode = "prompt" | "reply" | "blocked";

export interface OverlayHostCallbacks {
  submit(text: string): void;
  quit(): void;
  draftCommand(name: string): boolean;
  switchSession(session: PickerSession): void;
  command(name: string, arg: string): void;
  currentSessionId(): string | null;
  projectRoot(): Promise<string>;
  lastTurnId(): string | undefined;
  mode(): PromptMode;
  size(): { width: number; height: number };
  notify(): void;
}

export class OverlayHost {
  readonly node: BoxRenderable;
  private history = new PromptHistory();
  private seededUsers = 0;
  private pastes = new PasteStore();
  private completion: CompletionHost;
  private picker: SessionPicker;
  private diff: DiffViewer;
  private hsearch = new HistorySearch();
  readonly list = new ListPicker();
  private listView: ListPickerView;
  private help = false;
  private recalled: string | null = null;
  private input: TextareaRenderable;
  private focusInput: () => void;
  private cb: OverlayHostCallbacks;
  private helpView: HelpView;
  private pickerView: PickerView;
  private diffView: DiffOverlayView;
  private askFull = new AskFullView();
  private askFullView: AskFullOverlayView;
  private hsearchView: HistorySearchView;

  constructor(ctx: RenderContext, client: DaemonClient, input: TextareaRenderable, focusInput: () => void, cb: OverlayHostCallbacks, theme: Theme = DARK_THEME) {
    this.input = input;
    this.focusInput = focusInput;
    this.cb = cb;
    this.node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0 });
    this.completion = new CompletionHost(ctx, client, input, {
      sessionId: () => cb.currentSessionId(),
      submit: (text) => cb.submit(text),
      setPrompt: (text, cursor) => this.setPromptText(text, cursor),
      notify: () => cb.notify(),
      projectRoot: () => cb.projectRoot(),
    }, theme);
    this.picker = new SessionPicker(client);
    this.diff = new DiffViewer(async (source: DiffSource, turnId?: string) => {
      const res = await client.request<{ files?: DiffFileInput[] }>("diff.get", {
        sessionId: cb.currentSessionId(),
        source,
        ...(turnId !== undefined ? { turnId } : {}),
      });
      return res.files ?? [];
    });
    this.helpView = createHelp(ctx, theme);
    this.pickerView = createPicker(ctx, theme);
    this.diffView = createDiffOverlay(ctx, theme);
    this.askFullView = createAskFullOverlay(ctx, theme);
    this.hsearchView = createHistorySearch(ctx, theme);
    this.listView = createListPicker(ctx, theme);
    for (const n of [this.completion.paletteView.node, this.completion.atView.node, this.pickerView.node, this.listView.node, this.diffView.node, this.askFullView.node, this.helpView.node, this.hsearchView.node]) this.node.add(n);
    this.renderAll();
  }

  hasOverlay(): boolean {
    return this.completion.open || this.picker.open || this.list.open || this.diff.open || this.askFull.open || this.help || this.hsearch.open;
  }

  private ownsKeys(): boolean {
    return this.picker.open || this.list.open || this.diff.open || this.askFull.open || this.help || this.hsearch.open;
  }

  openAskFull(ask: OpenAsk): void {    this.completion.close();
    this.picker.close();
    this.list.close();
    this.diff.close();
    this.help = false;
    this.hsearch.open = false;
    this.input.blur();
    const parts: string[] = [];
    if (ask.reviewReason !== undefined) parts.push(ask.reviewReason);
    if (ask.diffPreview) {
      if (parts.length > 0) parts.push("");
      parts.push(ask.diffPreview);
    }
    if (parts.length === 0) parts.push(ask.title || ask.tool || ask.kind);
    this.askFull.show(ask.title || ask.tool || ask.kind, parts.join("\n"));
    this.renderAll();
  }

  get askFullOpen(): boolean {
    return this.askFull.open;
  }

  openList(): void {
    this.completion.close();
    this.picker.close();
    this.diff.close();
    this.help = false;
    this.hsearch.open = false;
    this.input.blur();
    this.renderAll();
  }

  openSessions(): void {
    void this.openPicker();
  }

  closeOverlays(): void {
    this.completion.close();
    this.picker.close();
    this.list.close();
    this.diff.close();
    this.askFull.close();
    this.help = false;
    this.hsearch.open = false;
    this.renderAll();
  }

  resetForSession(): void {
    this.history = new PromptHistory();
    this.seededUsers = 0;
    this.pastes = new PasteStore();
    this.closeOverlays();
  }

  syncHistory(rows: Row[]): void {
    if (this.history.isBrowsing()) return;
    const users = rows.filter((r) => r.kind === "user").map((r) => r.text);
    if (users.length < this.seededUsers) this.seededUsers = 0;
    if (users.length > this.seededUsers) {
      this.history.seed(users.slice(this.seededUsers));
      this.seededUsers = users.length;
    }
  }

  onInputChanged(): void {
    const text = this.input.plainText;
    this.pastes.prune(text);
    if (this.recalled !== null && text !== this.recalled) this.recalled = null;
    this.completion.onInputChanged(this.cb.mode() === "prompt" && this.recalled === null);
    this.renderAll();
  }

  handlePaste(event: PasteEvent): void {
    if (!this.input.focused || this.cb.mode() !== "prompt") return;
    const collapsed = this.pastes.collapse(cleanPastedBytes(event.bytes));
    if (collapsed.marker === null) return;
    event.preventDefault();
    this.input.insertText(collapsed.insert);
  }

  prepareSubmit(raw: string): string | null {
    const expanded = this.pastes.expand(raw);
    this.history.push(expanded);
    this.completion.close();
    this.recalled = null;
    const trimmed = expanded.trim();
    const space = trimmed.search(/\s/);
    const name = space === -1 ? trimmed : trimmed.slice(0, space);
    const arg = space === -1 ? "" : trimmed.slice(space + 1).trim();
    const local = LOCAL_COMMANDS.find((c) => c.name === name) ?? ((name === "/rewind" || name === "/rules") && arg === "" ? { name } : undefined);
    this.renderAll();
    if (local === undefined) return expanded;
    this.runLocal(local.name, arg);
    return null;
  }

  handleKey(key: KeyEvent): boolean {
    if (this.help) {
      key.preventDefault();
      this.closeAndRefocus(() => { this.help = false; });
      return true;
    }
    if (this.hsearch.open) return this.searchKey(key);
    if (this.picker.open) return this.pickerKey(key);
    if (this.list.open) return this.listKey(key);
    if (this.diff.open) return this.diffKey(key);
    if (this.askFull.open) return this.askFullKey(key);
    const mode = this.cb.mode();
    if (mode === "blocked") return false;
    if (key.ctrl && key.name === "s" && mode === "prompt") {
      key.preventDefault();
      void this.openPicker();
      return true;
    }
    if (key.ctrl && key.name === "r" && mode === "prompt") {
      key.preventDefault();
      this.closeOverlays();
      this.hsearch.begin();
      this.input.blur();
      this.renderAll();
      return true;
    }
    if (mode === "prompt" && key.sequence === "?" && !key.ctrl && !key.meta && this.input.plainText.length === 0) {
      key.preventDefault();
      this.runLocal("/help", "");
      return true;
    }
    if (this.completion.handleKey(key)) {
      this.renderAll();
      return true;
    }
    if (mode !== "prompt" || key.ctrl || key.meta || (key.name !== "up" && key.name !== "down")) return false;
    if (key.shift === true) return false;
    const row = this.input.logicalCursor.row;
    if (key.name === "up" ? row !== 0 : row !== this.input.lineCount - 1) return false;
    const recalled = key.name === "up" ? this.history.recallUp(this.input.plainText) : this.history.recallDown();
    if (recalled === null) return false;
    key.preventDefault();
    this.recalled = recalled;
    this.setPromptText(recalled);
    return true;
  }

  renderAll(): void {
    this.node.visible = this.hasOverlay();
    this.completion.render();
    this.pickerView.render(this.picker);
    const size = this.cb.size();
    this.diffView.render(this.diff, size.width, size.height);
    this.askFullView.render(this.askFull, size.width, size.height);
    this.helpView.render(this.help);
    this.listView.render(this.list, Math.max(5, Math.min(14, size.height - 12)));
    this.hsearchView.render({
      open: this.hsearch.open,
      query: this.hsearch.query,
      matches: this.history.search(this.hsearch.query),
      highlighted: this.hsearch.highlighted,
    });
  }

  private closeAndRefocus(close: () => void): void {
    close();
    if (this.cb.mode() !== "blocked") this.focusInput();
    this.renderAll();
  }

  private searchKey(key: KeyEvent): boolean {
    key.preventDefault();
    const matches = this.history.search(this.hsearch.query);
    if (key.ctrl && key.name === "r") {
      if (matches.length > 0) this.hsearch.highlighted = Math.min(this.hsearch.highlighted + 1, matches.length - 1);
      this.renderAll();
      return true;
    }
    const action = this.hsearch.key(key, matches);
    if (action.type === "close") this.closeAndRefocus(() => { this.hsearch.open = false; });
    else if (action.type === "recall") {
      this.closeAndRefocus(() => { this.hsearch.open = false; });
      this.recalled = action.text;
      this.setPromptText(action.text);
    } else this.renderAll();
    return true;
  }

  private listKey(key: KeyEvent): boolean {
    key.preventDefault();
    const outcome = this.list.handleKey(key);
    if (outcome.type === "pick") {
      const spec = this.list.spec;
      this.closeAndRefocus(() => this.list.close());
      spec?.onPick(outcome.value);
    } else if (outcome.type === "close") this.closeAndRefocus(() => this.list.close());
    this.renderAll();
    return true;
  }

  private pickerKey(key: KeyEvent): boolean {
    key.preventDefault();
    void this.picker.handleKey(key).then((outcome) => {
      if (outcome.type === "switch") {
        this.closeAndRefocus(() => this.picker.close());
        this.cb.switchSession(outcome.session);
      } else if (outcome.type === "new") {
        this.closeAndRefocus(() => this.picker.close());
        this.cb.command("/new", "");
      } else if (outcome.type === "close") this.closeAndRefocus(() => this.picker.close());
      this.renderAll();
      this.cb.notify();
    });
    return true;
  }

  private diffKey(key: KeyEvent): boolean {
    key.preventDefault();
    const { result, reload } = this.diff.key(key);
    if (result === "close") this.closeAndRefocus(() => this.diff.close());
    else if (reload !== undefined) void this.diff.load(reload).then(() => this.cb.notify());
    else if (result !== "changed" && result !== "none") this.diffView.scroll(result);
    this.renderAll();
    return true;
  }

  private askFullKey(key: KeyEvent): boolean {
    key.preventDefault();
    if (this.askFull.key(key.name) === "close") this.closeAndRefocus(() => this.askFull.close());
    this.renderAll();
    return true;
  }

  private runLocal(name: string, arg: string): void {
    if (name === "/help") {
      this.closeOverlays();
      this.help = true;
      this.input.blur();
      this.renderAll();
    } else if (name === "/sessions") void this.openPicker();
    else if (name === "/diff") {
      if (!this.cb.draftCommand(name)) void this.openDiff();
    } else if (name === "/quit") this.cb.quit();
    else this.cb.command(name, arg);
  }

  private async openPicker(): Promise<void> {
    this.closeOverlays();
    this.input.blur();
    const root = await this.cb.projectRoot().catch(() => "");
    await this.picker.show(root);
    this.renderAll();
    this.cb.notify();
  }

  private async openDiff(): Promise<void> {
    this.closeOverlays();
    this.input.blur();
    const shown = this.diff.show(this.cb.lastTurnId());
    this.renderAll();
    this.cb.notify();
    await shown;
    this.renderAll();
    this.cb.notify();
  }

  private setPromptText(text: string, cursor = text.length): void {
    this.input.setText(text);
    this.input.cursorOffset = this.input.editBuffer.stringIndexToCellOffset(cursor);
    this.onInputChanged();
    this.cb.notify();
  }
}
