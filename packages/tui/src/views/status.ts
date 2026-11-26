import { BoxRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { Snapshot } from "../store.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface StatusView {
  node: BoxRenderable;
  render(snap: Snapshot, extra?: string): void;
}

export function createStatus(ctx: RenderContext, theme: Theme = DARK_THEME): StatusView {
  const node = new BoxRenderable(ctx, {
    flexDirection: "row",
    justifyContent: "space-between",
    backgroundColor: theme.surface,
    paddingLeft: 1,
    paddingRight: 1,
    flexShrink: 0,
  });
  const left = new TextRenderable(ctx, { content: "", fg: theme.text, flexShrink: 1 });
  const right = new TextRenderable(ctx, { content: "", fg: theme.muted, flexShrink: 0 });
  node.add(left);
  node.add(right);
  const render = (snap: Snapshot, extra?: string): void => {
    const parts = [snap.title, snap.mode, snap.model, snap.turnState]
      .filter((p): p is string => p !== undefined)
      .map((p) => sanitizeText(p).replace(/\n/g, " "));
    if (extra) parts.push(sanitizeText(extra).replace(/\n/g, " "));
    left.content = parts.join(" · ");
    right.content = snap.turnState === "idle" ? "/help" : "esc interrupt";
  };
  return { node, render };
}
