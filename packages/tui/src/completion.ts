import type { KeyEvent, RenderContext, TextareaRenderable } from "@opentui/core";
import type { DaemonClient } from "../../../src/client/types.ts";
import { AtCompleter, parseAtPrefix } from "./editor/atcomplete.ts";
import { SlashPalette, toPaletteCommands } from "./palette.ts";
import { DARK_THEME, type Theme } from "./theme.ts";
import { createAtList, createPalette, type AtListView, type PaletteView } from "./views/palette.ts";

export interface CompletionCallbacks {
  sessionId(): string | null;
  submit(text: string): void;
  setPrompt(text: string, cursor?: number): void;
  notify(): void;
  projectRoot?(): Promise<string | undefined> | string | undefined;
}

const PALETTE_QUERY = /^\/(\S*)$/;

export class CompletionHost {
  readonly palette = new SlashPalette();
  readonly at: AtCompleter;
  readonly paletteView: PaletteView;
  readonly atView: AtListView;
  private client: DaemonClient;
  private input: TextareaRenderable;
  private cb: CompletionCallbacks;

  constructor(ctx: RenderContext, client: DaemonClient, input: TextareaRenderable, cb: CompletionCallbacks, theme: Theme = DARK_THEME) {
    this.client = client;
    this.input = input;
    this.cb = cb;
    this.at = new AtCompleter((p) => this.completeFiles(p), () => {
      this.render();
      this.cb.notify();
    });
    this.paletteView = createPalette(ctx, theme);
    this.atView = createAtList(ctx, theme);
  }

  get open(): boolean {
    return this.palette.open || this.at.open;
  }

  close(): void {
    this.palette.open = false;
    this.at.close();
  }

  onInputChanged(allowOpen: boolean): void {
    const text = this.input.plainText;
    const slash = allowOpen ? PALETTE_QUERY.exec(text) : null;
    if (slash !== null) {
      const wasOpen = this.palette.open;
      this.palette.open = true;
      if (!wasOpen || this.palette.query !== slash[1]) this.palette.setQuery(slash[1] ?? "");
      if (!wasOpen && this.palette.loadFailed) void this.palette.retry(() => this.loadCommands()).then(() => this.cb.notify());
      else void this.palette.ensureLoaded(() => this.loadCommands()).then(() => this.cb.notify());
    } else {
      this.palette.open = false;
    }
    const idx = this.input.editBuffer.cellOffsetToStringIndex(this.input.cursorOffset);
    const parsed = allowOpen ? parseAtPrefix(text.slice(0, idx)) : null;
    this.at.type(parsed === null || parsed.suffix.length > 0 ? null : parsed.prefix);
  }

  handleKey(key: KeyEvent): boolean {
    if (this.palette.open) return this.paletteKey(key);
    if (this.at.open) return this.atKey(key);
    return false;
  }

  render(): void {
    const p = this.palette;
    this.paletteView.render(p.open, p.filtered(), p.highlighted, p.open && !p.loaded && !p.loadFailed, p.loadFailed);
    this.atView.render(this.at.open, this.at.completions, this.at.highlighted);
  }

  private paletteKey(key: KeyEvent): boolean {
    if (key.name === "escape") {
      key.preventDefault();
      this.palette.open = false;
      return true;
    }
    if (key.name === "up" || key.name === "down") {
      key.preventDefault();
      this.palette.move(key.name === "up" ? -1 : 1);
      return true;
    }
    if (key.name !== "tab" && key.name !== "return") return false;
    const cmd = this.palette.current();
    if (cmd === null) return false;
    key.preventDefault();
    this.palette.open = false;
    if (key.name === "tab" || cmd.takesArgs) this.cb.setPrompt(cmd.takesArgs ? `${cmd.name} ` : cmd.name);
    else this.cb.submit(cmd.name);
    return true;
  }

  private atKey(key: KeyEvent): boolean {
    if (key.name === "escape") {
      key.preventDefault();
      this.at.close();
      return true;
    }
    if (key.name === "up" || key.name === "down") {
      key.preventDefault();
      this.at.move(key.name === "up" ? -1 : 1);
      return true;
    }
    if (key.name !== "tab" && key.name !== "return") return false;
    const choice = this.at.current();
    if (choice === null) return false;
    key.preventDefault();
    this.acceptFile(choice);
    return true;
  }

  private acceptFile(choice: string): void {
    const text = this.input.plainText;
    const idx = this.input.editBuffer.cellOffsetToStringIndex(this.input.cursorOffset);
    const parsed = parseAtPrefix(text.slice(0, idx));
    this.at.close();
    if (parsed === null) return;
    const insert = `@${choice}${choice.endsWith("/") ? "" : " "}`;
    this.cb.setPrompt(`${text.slice(0, parsed.start)}${insert}${text.slice(idx)}`, parsed.start + insert.length);
  }

  private async loadCommands() {
    const root = await this.cb.projectRoot?.();
    const res = await this.client.request<{ commands?: Array<{ name: string; description: string; args?: unknown }> }>(
      "commands.list",
      root !== undefined && root.length > 0 ? { projectRoot: root } : {},
    );
    return toPaletteCommands(res.commands ?? []);
  }

  private async completeFiles(prefix: string): Promise<string[]> {
    try {
      const res = await this.client.request<{ completions?: unknown }>("files.complete", {
        sessionId: this.cb.sessionId(),
        prefix,
        limit: 10,
      });
      return Array.isArray(res.completions) ? res.completions.filter((c): c is string => typeof c === "string") : [];
    } catch {
      return [];
    }
  }
}
