import { BoxRenderable } from "@opentui/core";
import { lineRenderer, type Line } from "./clear.ts";
import { windowed } from "./palette.ts";
import type { RenderContext } from "@opentui/core";
import type { DaemonClient } from "../../../../src/client/types.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface PickerSession {
  sessionId: string;
  title?: string;
  projectRoot: string;
  mode?: string;
  turnCount?: number;
  unread?: boolean;
}

export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const t = p.replace(/[\\/]+$/, "");
    return process.platform === "win32" ? t.replace(/\//g, "\\").toLowerCase() : t;
  };
  return norm(a) === norm(b);
}

export function shortId(id: string): string {
  return id.length <= 8 ? id : id.slice(0, 8);
}

export function pickerLabel(s: PickerSession): string {
  return `${s.title ?? s.sessionId} ${s.sessionId}`;
}

export function filterSessions(items: PickerSession[], filter: string): PickerSession[] {
  const q = filter.toLowerCase();
  if (q.length === 0) return items;
  return items.filter((s) => pickerLabel(s).toLowerCase().includes(q));
}

export type PickerOutcome =
  | { type: "none" }
  | { type: "close" }
  | { type: "switch"; session: PickerSession }
  | { type: "new" }
  | { type: "changed" };

export class SessionPicker {
  open = false;
  items: PickerSession[] = [];
  loadError: string | null = null;
  filter = "";
  highlighted = 0;
  showAll = false;
  confirmingArchive = false;
  confirmingDelete = false;
  renaming = false;
  renameText = "";
  version = 0;
  private projectRoot = "";
  private client: DaemonClient;

  constructor(client: DaemonClient) {
    this.client = client;
  }

  async show(currentProjectRoot: string): Promise<void> {
    this.open = true;
    this.filter = "";
    this.highlighted = 0;
    this.showAll = false;
    this.confirmingArchive = false;
    this.confirmingDelete = false;
    this.renaming = false;
    this.projectRoot = currentProjectRoot;
    await this.reload();
  }

  async reload(): Promise<void> {
    let sessions: PickerSession[] = [];
    try {
      const res = await this.client.request<{ sessions: PickerSession[] }>("sessions.list", {});
      sessions = res.sessions ?? [];
      this.loadError = null;
    } catch (e) {
      sessions = [];
      this.loadError = e instanceof Error ? e.message : String(e);
    }
    this.items = sessions;
    this.highlighted = 0;
    this.version++;
  }

  visible(): PickerSession[] {
    const scoped = this.showAll ? this.items : this.items.filter((s) => samePath(s.projectRoot, this.projectRoot));
    return filterSessions(scoped, this.filter);
  }

  selected(): PickerSession | null {
    const list = this.visible();
    if (list.length === 0) return null;
    return list[Math.min(this.highlighted, list.length - 1)] ?? null;
  }

  close(): void {
    this.open = false;
    this.confirmingArchive = false;
    this.confirmingDelete = false;
    this.renaming = false;
  }

  async handleKey(key: { name: string; sequence?: string; ctrl?: boolean }): Promise<PickerOutcome> {
    if (!this.renaming && !this.confirmingArchive && !this.confirmingDelete) {
      if (!key.ctrl && this.filter.length === 0 && key.name === "n") return { type: "new" };
      if (!key.ctrl && this.filter.length === 0 && key.name === "d") {
        if (this.selected()) {
          this.confirmingDelete = true;
          return { type: "changed" };
        }
        return { type: "none" };
      }
      if ((key.ctrl && key.name === "r") || (!key.ctrl && this.filter.length === 0 && key.name === "r")) {
        const target = this.selected();
        if (target) {
          this.renaming = true;
          this.renameText = target.title ?? "";
          return { type: "changed" };
        }
        return { type: "none" };
      }
      if ((key.ctrl && key.name === "d") || (!key.ctrl && this.filter.length === 0 && key.name === "a")) {
        if (this.selected()) {
          this.confirmingArchive = true;
          return { type: "changed" };
        }
        return { type: "none" };
      }
    }
    if (key.ctrl) return { type: "none" };
    if (this.renaming) {
      if (key.name === "escape") {
        this.renaming = false;
        return { type: "changed" };
      }
      if (key.name === "return") {
        const target = this.selected();
        const name = this.renameText.trim();
        if (target && name.length > 0) {
          try {
            await this.client.request("sessions.rename", { sessionId: target.sessionId, title: name });
            target.title = name;
          } catch { /* keep old title */ }
        }
        this.renaming = false;
        return { type: "changed" };
      }
      if (key.name === "backspace") {
        this.renameText = this.renameText.slice(0, -1);
        return { type: "changed" };
      }
      if (key.sequence && key.sequence.length === 1) {
        this.renameText += key.sequence;
        return { type: "changed" };
      }
      return { type: "none" };
    }
    if (this.confirmingDelete) {
      if (key.name === "y" || key.sequence === "y") {
        const target = this.selected();
        if (target) {
          try {
            await this.client.request("sessions.delete", { sessionId: target.sessionId });
            this.items = this.items.filter((s) => s.sessionId !== target.sessionId);
            this.highlighted = 0;
          } catch (e) {
            this.loadError = e instanceof Error ? e.message : String(e);
          }
        }
        this.confirmingDelete = false;
        return { type: "changed" };
      }
      if (key.name === "escape" || key.name === "n" || key.sequence === "n") {
        this.confirmingDelete = false;
        return { type: "changed" };
      }
      return { type: "none" };
    }
    if (this.confirmingArchive) {
      if (key.name === "y" || key.sequence === "y") {
        const target = this.selected();
        if (target) {
          try {
            await this.client.request("sessions.archive", { sessionId: target.sessionId });
            this.items = this.items.filter((s) => s.sessionId !== target.sessionId);
            this.highlighted = 0;
          } catch { /* keep item */ }
        }
        this.confirmingArchive = false;
        return { type: "changed" };
      }
      if (key.name === "escape" || key.name === "n" || key.sequence === "n") {
        this.confirmingArchive = false;
        return { type: "changed" };
      }
      return { type: "none" };
    }
    switch (key.name) {
      case "escape": return { type: "close" };
      case "up": this.move(-1); return { type: "changed" };
      case "down": this.move(1); return { type: "changed" };
      case "tab": this.showAll = !this.showAll; this.highlighted = 0; return { type: "changed" };
      case "return": {
        const target = this.selected();
        if (target) return { type: "switch", session: target };
        return { type: "none" };
      }
      case "backspace": this.filter = this.filter.slice(0, -1); this.highlighted = 0; return { type: "changed" };
      default: break;
    }
    if (key.sequence && key.sequence.length === 1 && !key.ctrl) {
      this.filter += key.sequence;
      this.highlighted = 0;
      return { type: "changed" };
    }
    return { type: "none" };
  }

  private move(delta: number): void {
    const n = this.visible().length;
    if (n === 0) return;
    this.highlighted = (this.highlighted + delta + n) % n;
  }
}

export interface PickerView {
  node: BoxRenderable;
  render(picker: SessionPicker): void;
}

const flat = (text: string): string => sanitizeText(text).replace(/\n/g, " ");

export function pickerLines(picker: SessionPicker, theme: Theme = DARK_THEME): Line[] {
  if (!picker.open) return [];
  const scope = picker.showAll ? "all projects (tab: project)" : "this project (tab: all)";
  const lines: Line[] = [{ content: `filter: ${flat(picker.filter)} · ${scope} · enter open · n new · r rename · a archive · d delete · esc`, fg: theme.muted }];
  if (picker.loadError !== null) return [...lines, { content: `sessions failed: ${flat(picker.loadError)}`, fg: theme.error }];
  if (picker.confirmingArchive) {
    const target = picker.selected();
    return [...lines, { content: `archive ${flat(target?.title ?? target?.sessionId ?? "")}? (y/n)`, fg: theme.error }];
  }
  if (picker.confirmingDelete) {
    const target = picker.selected();
    return [...lines, { content: `delete ${flat(target?.title ?? target?.sessionId ?? "")} for good? (y/n)`, fg: theme.error }];
  }
  if (picker.renaming) return [...lines, { content: `rename to: ${flat(picker.renameText)} (enter ok, esc cancel)`, fg: theme.text }];
  const list = picker.visible();
  if (list.length === 0) return [...lines, { content: "no sessions", fg: theme.muted }];
  const view = windowed(list, picker.highlighted, 10);
  view.items.forEach((s, i) => {
    const on = view.start + i === picker.highlighted;
    const meta = `${flat(shortId(s.sessionId))}${s.mode ? ` ${flat(s.mode)}` : ""}${typeof s.turnCount === "number" ? ` ${s.turnCount} turns` : ""}${s.unread ? " •unread" : ""}`;
    lines.push({ content: `${on ? "> " : "  "}${flat(s.title ?? "(untitled)")}  ${meta}`, fg: on ? theme.selectionFg : theme.text });
  });
  return lines;
}

export function createPicker(ctx: RenderContext, theme: Theme = DARK_THEME): PickerView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, borderColor: theme.border, title: "sessions" });
  const draw = lineRenderer(ctx, node);
  const render = (picker: SessionPicker): void => {
    node.visible = picker.open;
    draw(pickerLines(picker, theme));
  };
  return { node, render };
}
