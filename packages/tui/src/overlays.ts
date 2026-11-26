import { BoxRenderable } from "@opentui/core";
import type { KeyEvent, PasteEvent, RenderContext, TextareaRenderable } from "@opentui/core";
import type { DaemonClient } from "../../../src/client/types.ts";
import type { Row } from "./rows.ts";
import { PromptHistory } from "./editor/history.ts";
import { PasteStore, cleanPastedBytes } from "./editor/pastes.ts";
import { AtCompleter, parseAtPrefix } from "./editor/atcomplete.ts";
import { LOCAL_COMMANDS, SlashPalette, toPaletteCommands } from "./palette.ts";
import { HistorySearch } from "./historysearch.ts";
import { SessionPicker, type PickerSession } from "./views/picker.ts";
import { buildUnifiedDiff, type DiffFileInput } from "./diff.ts";
import { createPalette, createAtList, createHelp, type AtListView, type HelpView, type PaletteView } from "./views/palette.ts";
import { createPicker, type PickerView } from "./views/picker.ts";
import { createDiffOverlay, type DiffOverlayView } from "./views/diff.ts";
import { createHistorySearch, type HistorySearchView } from "./views/history.ts";

export interface OverlayHostCallbacks {
  submit(text: string): void;
  quit(): void;
  switchSession(session: PickerSession): void;
  currentSessionId(): string;
  projectRoot(): Promise<string>;
  hasBlockingAsk(): boolean;
  notify(): void;
}

export class OverlayHost {
  readonly node: BoxRenderable;
  private history = new PromptHistory();
  private seededUsers = 0;
  private pastes = new PasteStore();
  private palette = new SlashPalette();
  private at: AtCompleter;
  private picker: SessionPicker;
  private client: DaemonClient;
  private input: TextareaRenderable;
  private focusInput: () => void;
  private cb: OverlayHostCallbacks;
  private hsearch = new HistorySearch();
  private diff = { open: false, loading: false, error: null as string | null, text: "" };
  private help = false;
  private paletteView: PaletteView;
  private atView: AtListView;
  private helpView: HelpView;
  private pickerView: PickerView;
  private diffView: DiffOverlayView;
  private hsearchView: HistorySearchView;

  constructor(
    ctx: RenderContext,
    client: DaemonClient,
    input: TextareaRenderable,
    focusInput: () => void,
    cb: OverlayHostCallbacks,
  ) {
    this.client = client;
    this.input = input;
    this.focusInput = focusInput;
    this.cb = cb;
    this.node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0 });
    this.at = new AtCompleter((p) => this.completeFiles(p), () => { this.renderAll(); this.cb.notify(); });
    this.picker = new SessionPicker(client);
    this.paletteView = createPalette(ctx);
    this.atView = createAtList(ctx);
    this.helpView = createHelp(ctx);
    this.pickerView = createPicker(ctx);
    this.diffView = createDiffOverlay(ctx);
    this.hsearchView = createHistorySearch(ctx);
    this.node.add(this.paletteView.node);
    this.node.add(this.atView.node);
    this.node.add(this.pickerView.node);
    this.node.add(this.diffView.node);
    this.node.add(this.helpView.node);
    this.node.add(this.hsearchView.node);
    this.renderAll();
  }

  hasOverlay(): boolean {
    return this.palette.open || this.at.open || this.picker.open || this.diff.open || this.help || this.hsearch.open;
  }

  closeOverlays(): void {
    this.palette.open = false;
    this.at.close();
    this.picker.close();
    this.diff.open = false;
    this.help = false;
    this.hsearch.open = false;
    this.renderAll();
  }

  resetForSession(): void {
    this.history = new PromptHistory();
    this.seededUsers = 0;
    this.closeOverlays();
  }

  syncHistory(rows: Row[]): void {
    if (this.history.isBrowsing()) return;
    const users: string[] = [];
    for (const row of rows) if (row.kind === "user") users.push(row.text);
    if (users.length < this.seededUsers) this.seededUsers = 0;
    if (users.length > this.seededUsers) {
      this.history.seed(users.slice(this.seededUsers));
      this.seededUsers = users.length;
    }
  }

  onInputChanged(): void {
    const node = this.input;
    const text = node.plainText;
    this.pastes.prune(text);
    if (text.startsWith("/") && !text.startsWith("//")) {
      this.palette.open = true;
      this.palette.setQuery(text.slice(1));
      void this.palette.ensureLoaded(() => this.loadCommands()).then(() => this.cb.notify());
    } else {
      this.palette.open = false;
    }
    const idx = node.editBuffer.cellOffsetToStringIndex(node.cursorOffset);
    const parsed = parseAtPrefix(text.slice(0, idx));
    this.at.type(parsed === null ? null : parsed.prefix);
    this.renderAll();
  }

  handlePaste(event: PasteEvent): void {
    const collapsed = this.pastes.collapse(cleanPastedBytes(event.bytes));
    if (collapsed.marker === null) return;
    event.preventDefault();
    this.input.insertText(collapsed.insert);
  }

  prepareSubmit(raw: string): string | null {
    const expanded = this.pastes.expand(raw);
    this.history.push(expanded);
    this.palette.open = false;
    this.at.close();
    const trimmed = expanded.trim();
    if (trimmed.startsWith("/")) {
      const name = trimmed.slice(1).split(/\s+/)[0] ?? "";
      const local = LOCAL_COMMANDS.find((c) => c.name === `/${name}`);
      if (local !== undefined) {
        this.runLocal(local.name);
        this.renderAll();
        return null;
      }
    }
    this.renderAll();
    return expanded;
  }

  handleKey(key: KeyEvent): boolean {
    if (key.ctrl && key.name === "r") {
      key.preventDefault();
      this.closeOverlays();
      this.hsearch.begin();
      this.input.blur();
      this.renderAll();
      return true;
    }
    if (key.ctrl && key.name === "s") {
      key.preventDefault();
      void this.openPicker();
      return true;
    }
    if (this.picker.open) {
      key.preventDefault();
      void this.picker.handleKey(key).then((outcome) => {
        if (outcome.type === "switch") {
          this.picker.close();
          this.focusInput();
          this.cb.switchSession(outcome.session);
        } else if (outcome.type === "close") {
          this.picker.close();
          if (!this.cb.hasBlockingAsk()) this.focusInput();
        }
        this.renderAll();
        this.cb.notify();
      });
      return true;
    }
    if (this.hsearch.open) {
      key.preventDefault();
      const action = this.hsearch.key(key, this.history.search(this.hsearch.query));
      if (action.type === "close") {
        this.hsearch.open = false;
        if (!this.cb.hasBlockingAsk()) this.focusInput();
      } else if (action.type === "recall") {
        this.hsearch.open = false;
        this.setPromptText(action.text);
        if (!this.cb.hasBlockingAsk()) this.focusInput();
      }
      this.renderAll();
      return true;
    }
    if (this.diff.open) {
      if (key.name === "escape" || key.name === "r") {
        key.preventDefault();
        if (key.name === "escape") {
          this.diff.open = false;
          if (!this.cb.hasBlockingAsk()) this.focusInput();
        } else void this.openDiff();
        this.renderAll();
      }
      return true;
    }
    if (this.help) {
      if (key.name === "escape") {
        key.preventDefault();
        this.help = false;
        if (!this.cb.hasBlockingAsk()) this.focusInput();
        this.renderAll();
      }
      return true;
    }
    if (this.palette.open) {
      if (key.name === "escape") {
        key.preventDefault();
        this.palette.open = false;
        this.renderAll();
        return true;
      }
      if (key.name === "up" || key.name === "down") {
        key.preventDefault();
        this.palette.move(key.name === "up" ? -1 : 1);
        this.renderAll();
        return true;
      }
      if (key.name === "tab" || key.name === "return") {
        const cmd = this.palette.current();
        if (cmd !== null) {
          key.preventDefault();
          this.acceptCommand(cmd.name, cmd.takesArgs);
          return true;
        }
        return false;
      }
      return false;
    }
    if (this.at.open) {
      if (key.name === "escape") {
        key.preventDefault();
        this.at.close();
        this.renderAll();
        return true;
      }
      if (key.name === "up" || key.name === "down") {
        key.preventDefault();
        this.at.move(key.name === "up" ? -1 : 1);
        this.renderAll();
        return true;
      }
      if (key.name === "tab" || key.name === "return") {
        const choice = this.at.current();
        if (choice !== null) {
          key.preventDefault();
          this.acceptFile(choice);
          return true;
        }
        return false;
      }
      return false;
    }
    if (!key.ctrl && !key.meta && (key.name === "up" || key.name === "down")) {
      const row = this.input.logicalCursor.row;
      const last = this.input.lineCount - 1;
      if ((key.name === "up" && row === 0) || (key.name === "down" && row === last)) {
        const recalled = key.name === "up" ? this.history.recallUp(this.input.plainText) : this.history.recallDown();
        if (recalled === null) return false;
        key.preventDefault();
        this.setPromptText(recalled);
        return true;
      }
    }
    return false;
  }

  renderAll(): void {
    this.node.visible = this.hasOverlay();
    const loading = this.palette.open && !this.palette.loaded && !this.palette.loadFailed;
    this.paletteView.render(this.palette.open, this.palette.filtered(), this.palette.highlighted, loading);
    this.atView.render(this.at.open, this.at.completions, this.at.highlighted);
    this.pickerView.render(this.picker);
    this.diffView.render(this.diff);
    this.helpView.render(this.help);
    this.hsearchView.render({
      open: this.hsearch.open,
      query: this.hsearch.query,
      matches: this.history.search(this.hsearch.query),
      highlighted: this.hsearch.highlighted,
    });
  }

  private async loadCommands() {
    const res = await this.client.request<{ commands?: Array<{ name: string; description: string; args?: unknown }> }>(
      "commands.list",
      {},
    );
    return toPaletteCommands(res.commands ?? []);
  }

  private async completeFiles(prefix: string): Promise<string[]> {
    try {
      const res = await this.client.request<{ completions?: unknown }>("files.complete", {
        sessionId: this.cb.currentSessionId(),
        prefix,
        limit: 10,
      });
      const out = Array.isArray(res.completions) ? res.completions.filter((c): c is string => typeof c === "string") : [];
      this.renderAll();
      this.cb.notify();
      return out;
    } catch {
      return [];
    }
  }

  private acceptCommand(name: string, takesArgs: boolean): void {
    if (LOCAL_COMMANDS.some((c) => c.name === name)) {
      this.palette.open = false;
      this.runLocal(name);
      this.renderAll();
      return;
    }
    if (takesArgs) {
      this.palette.open = false;
      this.setPromptText(`${name} `);
      this.renderAll();
      return;
    }
    this.palette.open = false;
    this.setPromptText(name);
    this.renderAll();
    this.cb.submit(name);
  }

  private runLocal(name: string): void {
    if (name === "/help") {
      this.closeOverlays();
      this.help = true;
      this.input.blur();
    } else if (name === "/sessions") {
      void this.openPicker();
    } else if (name === "/diff") {
      void this.openDiff();
    } else if (name === "/quit") {
      this.cb.quit();
    }
  }

  private async openPicker(): Promise<void> {
    this.closeOverlays();
    this.input.clear();
    this.input.blur();
    const root = await this.cb.projectRoot().catch(() => "");
    await this.picker.show(root);
    this.renderAll();
    this.cb.notify();
  }

  private async openDiff(): Promise<void> {
    this.closeOverlays();
    this.input.blur();
    this.diff = { open: true, loading: true, error: null, text: "" };
    this.renderAll();
    this.cb.notify();
    try {
      const res = await this.client.request<{ files?: DiffFileInput[] }>("diff.get", { source: "all" });
      this.diff = { open: true, loading: false, error: null, text: buildUnifiedDiff(res.files ?? []) };
    } catch (e) {
      this.diff = { open: true, loading: false, error: e instanceof Error ? e.message : String(e), text: "" };
    }
    this.renderAll();
    this.cb.notify();
  }

  private setPromptText(text: string): void {
    this.input.setText(text);
    this.input.cursorOffset = this.input.editBuffer.stringIndexToCellOffset(text.length);
    this.onInputChanged();
    this.cb.notify();
  }

  private acceptFile(choice: string): void {
    const text = this.input.plainText;
    const idx = this.input.editBuffer.cellOffsetToStringIndex(this.input.cursorOffset);
    const parsed = parseAtPrefix(text.slice(0, idx));
    if (parsed === null) {
      this.at.close();
      return;
    }
    const next = `${text.slice(0, parsed.start)}@${choice} ${text.slice(idx)}`;
    this.at.close();
    this.input.setText(next);
    const pos = parsed.start + choice.length + 2;
    this.input.cursorOffset = this.input.editBuffer.stringIndexToCellOffset(pos);
    this.onInputChanged();
    this.cb.notify();
  }
}
