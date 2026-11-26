import { BoxRenderable, DiffRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { OpenAsk } from "../store.ts";
import { sanitizeText } from "../sanitize.ts";

export interface ApprovalsView {
  node: BoxRenderable;
  render(asks: OpenAsk[], denyReasonMode: boolean): void;
}

const HINTS = "1 once · 2 run · 3 project · d deny · R reason · esc dismiss";

export function createApprovals(ctx: RenderContext): ApprovalsView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0 });
  const render = (asks: OpenAsk[], denyReasonMode: boolean): void => {
    for (const child of node.getChildren()) node.remove(child);
    if (denyReasonMode) {
      node.add(new TextRenderable(ctx, { content: "deny reason: type text, enter to send, esc to cancel", fg: "red" }));
      return;
    }
    const ask = asks[0];
    if (!ask) return;
    const title = sanitizeText(ask.title || ask.tool || ask.kind);
    const head = new BoxRenderable(ctx, { flexDirection: "row", border: true, title: "approval", flexShrink: 0 });
    head.add(new TextRenderable(ctx, { content: `${title} ` }));
    head.add(new TextRenderable(ctx, { content: HINTS, fg: "gray" }));
    node.add(head);
    const diff = ask.diffPreview ? sanitizeText(ask.diffPreview) : "";
    if (diff) node.add(new DiffRenderable(ctx, { diff, view: "unified", showLineNumbers: false, height: 10 }));
  };
  return { node, render };
}
