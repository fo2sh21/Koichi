import { BoxRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { DaemonClient } from "../../../../src/client/types.ts";
import { sanitizeText } from "../sanitize.ts";

export interface PickerSession {
  sessionId: string;
  title?: string;
  projectRoot: string;
  mode?: string;
  turnCount?: number;
  unread?: boolean;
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
  | { type: "changed" };

export class SessionPicker {
  open = false;
  items: PickerSession[] = [];
  loadError: string | null = null;
  filter = "";
  highlighted = 0;
  showAll = false;
  confirmingArchive = false;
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
    sessions = [...sessions].reverse();
    this.items = sessions;
    this.highlighted = 0;
    this.version++;
  }

  visible(): PickerSession[] {
    const scoped = this.showAll ? this.items : this.items.filter((s) => s.projectRoot === this.projectRoot);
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
    this.renaming = false;
  }

  async handleKey(key: { name: string; sequence?: string; ctrl?: boolean }): Promise<PickerOutcome> {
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
    if (key.sequence === "r" || key.name === "r") {
      const target = this.selected();
      if (target) {
        this.renaming = true;
        this.renameText = target.title ?? "";
        return { type: "changed" };
      }
      return { type: "none" };
    }
    if (key.sequence === "a" || key.name === "a") {
      if (this.selected()) {
        this.confirmingArchive = true;
        return { type: "changed" };
      }
      return { type: "none" };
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

export function createPicker(ctx: RenderContext): PickerView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, title: "sessions" });
  const render = (picker: SessionPicker): void => {
    for (const child of node.getChildren()) node.remove(child);
    if (!picker.open) return;
    const scope = picker.showAll ? "all projects (tab: current)" : "this project (tab: all)";
    node.add(new TextRenderable(ctx, { content: `filter: ${sanitizeText(picker.filter)} · ${scope}` }));
    if (picker.confirmingArchive) {
      const target = picker.selected();
      node.add(new TextRenderable(ctx, { content: `archive ${sanitizeText(target?.title ?? target?.sessionId ?? "")}? (y/n)`, fg: "red" }));
      return;
    }
    if (picker.loadError !== null) {
      node.add(new TextRenderable(ctx, { content: `sessions failed: ${sanitizeText(picker.loadError)} (esc close)` }));
      return;
    }
    if (picker.renaming) {
      node.add(new TextRenderable(ctx, { content: `rename to: ${sanitizeText(picker.renameText)} (enter ok, esc cancel)` }));
      return;
    }
    const list = picker.visible();
    if (list.length === 0) {
      node.add(new TextRenderable(ctx, { content: "no sessions" }));
      return;
    }
    list.slice(0, 10).forEach((s, i) => {
      const marker = i === picker.highlighted ? "> " : "  ";
      const title = sanitizeText(s.title ?? s.sessionId);
      const meta = `${shortId(s.sessionId)}${s.mode ? ` ${sanitizeText(s.mode)}` : ""}${typeof s.turnCount === "number" ? ` ${s.turnCount}t` : ""}${s.unread ? " unread" : ""}`;
      node.add(new TextRenderable(ctx, { content: `${marker}${title} ${meta}`, fg: i === picker.highlighted ? "cyan" : undefined }));
    });
  };
  return { node, render };
}
