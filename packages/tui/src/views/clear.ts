import { TextRenderable } from "@opentui/core";
import type { BoxRenderable, RenderContext } from "@opentui/core";

export function clearChildren(node: BoxRenderable): void {
  for (const child of node.getChildren()) {
    node.remove(child);
    child.destroyRecursively();
  }
}

export interface Line {
  content: string;
  fg?: string;
}

export function lineRenderer(ctx: RenderContext, node: BoxRenderable): (lines: Line[]) => void {
  let last = "";
  return (lines: Line[]): void => {
    const key = JSON.stringify(lines);
    if (key === last) return;
    last = key;
    clearChildren(node);
    for (const line of lines) node.add(new TextRenderable(ctx, line.fg === undefined ? { content: line.content } : { content: line.content, fg: line.fg }));
  };
}
