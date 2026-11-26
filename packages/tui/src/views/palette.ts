import { BoxRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { PaletteCommand } from "../palette.ts";
import { sanitizeText } from "../sanitize.ts";

export interface PaletteView {
  node: BoxRenderable;
  render(open: boolean, commands: PaletteCommand[], highlighted: number, loading: boolean): void;
}

export function createPalette(ctx: RenderContext): PaletteView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, title: "commands" });
  const render = (open: boolean, commands: PaletteCommand[], highlighted: number, loading: boolean): void => {
    for (const child of node.getChildren()) node.remove(child);
    if (!open) return;
    if (loading) {
      node.add(new TextRenderable(ctx, { content: "loading commands…" }));
      return;
    }
    if (commands.length === 0) {
      node.add(new TextRenderable(ctx, { content: "no matching commands" }));
      return;
    }
    commands.slice(0, 10).forEach((cmd, i) => {
      const marker = i === highlighted ? "> " : "  ";
      node.add(new TextRenderable(ctx, { content: `${marker}${sanitizeText(cmd.name)} ${sanitizeText(cmd.description)}`, fg: i === highlighted ? "cyan" : undefined }));
    });
  };
  return { node, render };
}

export interface AtListView {
  node: BoxRenderable;
  render(open: boolean, completions: string[], highlighted: number): void;
}

export function createAtList(ctx: RenderContext): AtListView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, title: "files" });
  const render = (open: boolean, completions: string[], highlighted: number): void => {
    for (const child of node.getChildren()) node.remove(child);
    if (!open) return;
    completions.slice(0, 10).forEach((path, i) => {
      const marker = i === highlighted ? "> " : "  ";
      node.add(new TextRenderable(ctx, { content: `${marker}@${sanitizeText(path)}`, fg: i === highlighted ? "cyan" : undefined }));
    });
  };
  return { node, render };
}

const HELP_LINES = [
  "keys:",
  "  enter send · shift+enter newline · esc interrupt",
  "  up/down history · ctrl+r search history · ctrl+s sessions",
  "  / commands · @file paths · esc close overlay",
  "  approval: 1/y once · 2 run · 3 project · n deny",
  "commands:",
  "  /help /sessions /diff /quit",
];

export interface HelpView {
  node: BoxRenderable;
  render(open: boolean): void;
}

export function createHelp(ctx: RenderContext): HelpView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, title: "help" });
  const render = (open: boolean): void => {
    for (const child of node.getChildren()) node.remove(child);
    if (!open) return;
    for (const line of HELP_LINES) node.add(new TextRenderable(ctx, { content: line }));
  };
  return { node, render };
}
