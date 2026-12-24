import { BoxRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import { detailFits, HELD_DETAIL_LINES, HELD_TITLE_CHARS, type HeldViewState } from "../held.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";
import { clearChildren } from "./clear.ts";

const ROWS = 6;

export interface HeldPanel {
  node: BoxRenderable;
  render(state: HeldViewState): void;
}

const short = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function createHeldPanel(ctx: RenderContext, theme: Theme = DARK_THEME): HeldPanel {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0 });
  let last = "";
  const render = (state: HeldViewState): void => {
    const key = JSON.stringify(state);
    if (key === last) return;
    last = key;
    clearChildren(node);
    const { calls, selected, focused } = state;
    if (calls.length === 0) return;
    const box = new BoxRenderable(ctx, {
      flexDirection: "column",
      border: true,
      borderColor: focused ? theme.warning : theme.border,
      title: calls.length === 1 ? "Done, except this. Do it?" : `Done, except these ${calls.length} things. Do them?`,
      paddingLeft: 1,
      paddingRight: 1,
      flexShrink: 0,
    });
    const line = (content: string, fg: Theme["text"]): void => {
      box.add(new TextRenderable(ctx, { content: sanitizeText(content), fg }));
    };
    const start = Math.max(0, Math.min(selected - ROWS + 1, calls.length - ROWS));
    calls.slice(start, start + ROWS).forEach((call, n) => {
      const on = focused && start + n === selected;
      const mark = state.marks[call.heldId] ?? "?";
      line(`${on ? "❯" : " "} ${`[${mark}]`.padEnd(5)} ${short(call.title, HELD_TITLE_CHARS)}`, on ? theme.selectionFg : theme.text);
      if (!on) return;
      if (call.recheck) line("  you said yes to this before, but something it relies on has changed", theme.warning);
      if (call.reason) line(`  why: ${short(call.reason.replace(/\s+/g, " "), HELD_TITLE_CHARS)}`, theme.muted);
      if (detailFits(call)) for (const l of call.detail.split("\n")) line(`  ${l}`, theme.muted);
      else line(`  ${short(call.detail.split("\n").slice(0, HELD_DETAIL_LINES - 1).join("\n  "), 400)}\n  … v to read all of it`, theme.muted);
    });
    if (calls.length > ROWS) line(`  ${start + 1}-${start + ROWS} of ${calls.length}`, theme.muted);
    line(focused ? "↑↓ choose · y yes · n no · a yes to all · v read in full · enter send · tab back" : "tab to answer, or keep typing", theme.muted);
    if (state.busy) line("sending…", theme.muted);
    if (state.error) line(state.error, theme.error);
    node.add(box);
  };
  return { node, render };
}
