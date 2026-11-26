import { TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { Snapshot } from "../store.ts";

export interface StatusView {
  node: TextRenderable;
  render(snap: Snapshot, extra?: string): void;
}

export function createStatus(ctx: RenderContext): StatusView {
  const node = new TextRenderable(ctx, { content: "", flexShrink: 0 });
  const render = (snap: Snapshot, extra?: string): void => {
    const parts = [snap.title, snap.mode, snap.model, snap.turnState].filter((p) => p !== undefined);
    if (extra) parts.push(extra);
    node.content = parts.join(" · ");
  };
  return { node, render };
}
