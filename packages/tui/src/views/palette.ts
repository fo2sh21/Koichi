import { BoxRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { PaletteCommand } from "../palette.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";
import { lineRenderer, type Line } from "./clear.ts";

const flat = (text: string): string => sanitizeText(text).replace(/\n/g, " ");

function windowed<T>(items: T[], highlighted: number, size: number): { start: number; items: T[] } {
  const start = Math.max(0, Math.min(highlighted - size + 1, items.length - size));
  return { start, items: items.slice(start, start + size) };
}

export interface PaletteView {
  node: BoxRenderable;
  render(open: boolean, commands: PaletteCommand[], highlighted: number, loading: boolean, failed: boolean): void;
}

export function createPalette(ctx: RenderContext, theme: Theme = DARK_THEME): PaletteView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, borderColor: theme.border, title: "commands" });
  const draw = lineRenderer(ctx, node);
  const render = (open: boolean, commands: PaletteCommand[], highlighted: number, loading: boolean, failed: boolean): void => {
    node.visible = open;
    const lines: Line[] = [];
    if (open) {
      if (loading) lines.push({ content: "loading commands…", fg: theme.muted });
      else if (failed) lines.push({ content: "daemon commands unavailable (reopen to retry)", fg: theme.muted });
      if (!loading && commands.length === 0) lines.push({ content: "no matching commands", fg: theme.muted });
      const view = windowed(commands, highlighted, 10);
      view.items.forEach((cmd, i) => {
        const on = view.start + i === highlighted;
        lines.push({ content: `${on ? "> " : "  "}${flat(cmd.name)}  ${flat(cmd.description)}`, fg: on ? theme.selectionFg : theme.text });
      });
    }
    draw(lines);
  };
  return { node, render };
}

export interface AtListView {
  node: BoxRenderable;
  render(open: boolean, completions: string[], highlighted: number): void;
}

export function createAtList(ctx: RenderContext, theme: Theme = DARK_THEME): AtListView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, borderColor: theme.border, title: "files" });
  const draw = lineRenderer(ctx, node);
  const render = (open: boolean, completions: string[], highlighted: number): void => {
    node.visible = open;
    draw(open ? completions.slice(0, 10).map((path, i) => ({
      content: `${i === highlighted ? "> " : "  "}@${flat(path)}`,
      fg: i === highlighted ? theme.selectionFg : theme.text,
    })) : []);
  };
  return { node, render };
}

const HELP_LINES = [
  "keys",
  "  enter send (steers while a turn runs) · shift+enter newline · esc interrupt",
  "  ctrl+n new session · ctrl+s sessions · ctrl+p model · shift+tab plan/build",
  "  up/down history · ctrl+r search history · ctrl+c clear, twice to exit",
  "  pgup/pgdn scroll transcript a page · shift+up/down scroll one line",
  "  ctrl+o full tool output · ctrl+t reasoning · tab prompt/approval focus",
  "  / commands · @ file paths · esc closes any overlay",
  "  approval: 1/y allow once · 2 allow for this session · 3 deny · n deny with a reason",
  "           or type a message and press enter to deny with those instructions",
  "  held calls: tab to the list · y/n for each · a yes to all · enter sends the answers",
  "commands",
  "  /new /sessions /model /effort /mode /rename /folder /diff /help /quit",
  "  plus the daemon's commands in the / palette",
  "any key closes this panel",
];

export interface HelpView {
  node: BoxRenderable;
  render(open: boolean): void;
}

export function createHelp(ctx: RenderContext, theme: Theme = DARK_THEME): HelpView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, borderColor: theme.border, title: "help" });
  const draw = lineRenderer(ctx, node);
  const render = (open: boolean): void => {
    node.visible = open;
    draw(open ? HELP_LINES.map((content) => ({ content, fg: theme.text })) : []);
  };
  return { node, render };
}

export { windowed };
