import { BoxRenderable, ScrollBoxRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import { clearChildren } from "./clear.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";

export class AskFullView {
  open = false;
  title = "";
  lines: string[] = [];
  scroll = 0;
  rows = 1;

  show(title: string, text: string): void {
    this.open = true;
    this.title = title;
    this.lines = text.split("\n");
    this.scroll = 0;
  }

  close(): void {
    this.open = false;
    this.scroll = 0;
  }

  key(name: string): "close" | "scroll" | "none" {
    if (name === "escape") {
      this.close();
      return "close";
    }
    if (name === "up" || name === "k") {
      this.scroll = Math.max(0, this.scroll - 1);
      return "scroll";
    }
    if (name === "down" || name === "j") {
      this.scroll = Math.max(0, Math.min(this.maxScroll(), this.scroll + 1));
      return "scroll";
    }
    if (name === "pageup") {
      this.scroll = Math.max(0, this.scroll - 10);
      return "scroll";
    }
    if (name === "pagedown" || name === " ") {
      this.scroll = Math.max(0, Math.min(this.maxScroll(), this.scroll + 10));
      return "scroll";
    }
    return "none";
  }

  private maxScroll(): number {
    return Math.max(0, this.lines.length - this.rows);
  }
}

export interface AskFullOverlayView {
  node: BoxRenderable;
  render(view: AskFullView, width: number, height: number): void;
}

export function createAskFullOverlay(ctx: RenderContext, theme: Theme = DARK_THEME): AskFullOverlayView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, borderColor: theme.border, title: "full text" });
  let lastKey = "";

  const render = (view: AskFullView, width: number, height: number): void => {
    const key = `${view.open}:${view.title}:${view.lines.length}:${view.scroll}:${width}:${height}`;
    if (key === lastKey) return;
    lastKey = key;
    clearChildren(node);
    node.visible = view.open;
    if (!view.open) {
      node.height = "auto";
      return;
    }
    const boxHeight = Math.max(8, height - 4);
    node.height = boxHeight;
    node.title = `full text · ${sanitizeText(view.title)}`;
    node.add(new TextRenderable(ctx, { content: "up/down pgup/pgdn scroll · esc close", fg: theme.muted }));
    const rows = Math.max(1, boxHeight - 4);
    view.rows = rows;
    const body = new ScrollBoxRenderable(ctx, { flexGrow: 1, scrollY: true });
    body.add(new TextRenderable(ctx, { content: view.lines.slice(view.scroll, view.scroll + rows).map((l) => sanitizeText(l)).join("\n"), fg: theme.text }));
    node.add(body);
  };

  return { node, render };
}
