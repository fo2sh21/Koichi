import { BoxRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import { sanitizeText } from "../sanitize.ts";

export interface HistorySearchState {
  open: boolean;
  query: string;
  matches: string[];
  highlighted: number;
}

export interface HistorySearchView {
  node: BoxRenderable;
  render(state: HistorySearchState): void;
}

export function createHistorySearch(ctx: RenderContext): HistorySearchView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, title: "history" });
  const render = (state: HistorySearchState): void => {
    for (const child of node.getChildren()) node.remove(child);
    if (!state.open) return;
    node.add(new TextRenderable(ctx, { content: `search: ${sanitizeText(state.query)}` }));
    if (state.matches.length === 0) {
      node.add(new TextRenderable(ctx, { content: "no matches (enter recall, esc close)" }));
      return;
    }
    state.matches.slice(0, 10).forEach((m, i) => {
      const marker = i === state.highlighted ? "> " : "  ";
      const line = sanitizeText(m.split("\n")[0] ?? "");
      node.add(new TextRenderable(ctx, { content: `${marker}${line}`, fg: i === state.highlighted ? "cyan" : undefined }));
    });
  };
  return { node, render };
}
