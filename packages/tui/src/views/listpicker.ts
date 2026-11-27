import { BoxRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { ListPicker } from "../listpicker.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";
import { lineRenderer, type Line } from "./clear.ts";

const flat = (text: string): string => sanitizeText(text).replace(/\n/g, " ");

export function listLines(picker: ListPicker, rows: number, theme: Theme = DARK_THEME): Line[] {
  if (!picker.open || picker.spec === null) return [];
  const spec = picker.spec;
  const hint = spec.hint ?? (spec.allowCustom ? "type to filter or enter a custom value · enter pick · esc close" : "type to filter · enter pick · esc close");
  const lines: Line[] = [{ content: `filter: ${flat(picker.filter)} · ${hint}`, fg: theme.muted }];
  if (picker.loading) return [...lines, { content: "loading…", fg: theme.muted }];
  if (picker.error !== null) return [...lines, { content: flat(picker.error), fg: theme.error }];
  const list = picker.visible();
  if (list.length === 0) return [...lines, { content: spec.allowCustom ? "no match: enter uses what you typed" : "no match", fg: theme.muted }];
  const size = Math.max(3, rows);
  const start = Math.max(0, Math.min(picker.highlighted - Math.floor(size / 2), list.length - size));
  let lastGroup: string | undefined;
  list.slice(start, start + size).forEach((item, i) => {
    const on = start + i === picker.highlighted;
    const group = item.group !== undefined && item.group !== lastGroup && picker.filter.length === 0 ? `${flat(item.group)}  ` : "";
    lastGroup = item.group;
    const mark = item.current ? "● " : "  ";
    const detail = item.detail ? `  ${flat(item.detail)}` : "";
    const fg = item.disabled ? theme.muted : on ? theme.selectionFg : theme.text;
    lines.push({ content: `${on ? ">" : " "}${mark}${group}${flat(item.label)}${detail}`, fg });
  });
  if (list.length > size) lines.push({ content: `${list.length} items · ↑↓ pgup/pgdn`, fg: theme.muted });
  return lines;
}

export interface ListPickerView {
  node: BoxRenderable;
  render(picker: ListPicker, rows: number): void;
}

export function createListPicker(ctx: RenderContext, theme: Theme = DARK_THEME): ListPickerView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, borderColor: theme.borderFocus, title: "pick" });
  const draw = lineRenderer(ctx, node);
  const render = (picker: ListPicker, rows: number): void => {
    node.visible = picker.open;
    if (picker.spec) node.title = flat(picker.spec.title);
    draw(listLines(picker, rows, theme));
  };
  return { node, render };
}
