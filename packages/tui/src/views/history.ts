import { BoxRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import { sanitizeText } from "../sanitize.ts";
import { lineRenderer, type Line } from "./clear.ts";
import { windowed } from "./palette.ts";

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
  const draw = lineRenderer(ctx, node);
  const render = (state: HistorySearchState): void => {
    node.visible = state.open;
    const lines: Line[] = [];
    if (state.open) {
      lines.push({ content: `search: ${sanitizeText(state.query).replace(/\n/g, " ")}  (ctrl+r older · enter use · esc cancel)` });
      if (state.matches.length === 0) lines.push({ content: "no matches" });
      const view = windowed(state.matches, state.highlighted, 10);
      view.items.forEach((m, i) => {
        const on = view.start + i === state.highlighted;
        lines.push({ content: `${on ? "> " : "  "}${sanitizeText(m.split("\n")[0] ?? "")}`, ...(on ? { fg: "cyan" } : {}) });
      });
    }
    draw(lines);
  };
  return { node, render };
}
