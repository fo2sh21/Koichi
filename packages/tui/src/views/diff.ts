import { BoxRenderable, DiffRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";

export interface DiffOverlayState {
  open: boolean;
  loading: boolean;
  error: string | null;
  text: string;
}

export interface DiffOverlayView {
  node: BoxRenderable;
  render(state: DiffOverlayState): void;
}

export function createDiffOverlay(ctx: RenderContext): DiffOverlayView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, title: "diff" });
  const render = (state: DiffOverlayState): void => {
    for (const child of node.getChildren()) node.remove(child);
    if (!state.open) return;
    if (state.loading) {
      node.add(new TextRenderable(ctx, { content: "loading diff…" }));
      return;
    }
    if (state.error !== null) {
      node.add(new TextRenderable(ctx, { content: `diff failed: ${state.error} (r retry, esc close)` }));
      return;
    }
    if (state.text.length === 0) {
      node.add(new TextRenderable(ctx, { content: "no changes (esc close)" }));
      return;
    }
    node.add(new DiffRenderable(ctx, { diff: state.text, view: "unified", showLineNumbers: false }));
    node.add(new TextRenderable(ctx, { content: "(r refresh, esc close)" }));
  };
  return { node, render };
}
