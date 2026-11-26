import { BoxRenderable, DiffRenderable, TextRenderable } from "@opentui/core";
import { clearChildren } from "./clear.ts";
import type { RenderContext } from "@opentui/core";
import type { OpenAsk } from "../store.ts";
import { sanitizeText } from "../sanitize.ts";

export interface ApprovalsView {
  node: BoxRenderable;
  render(asks: OpenAsk[], denyReasonMode: boolean): void;
}

const HINTS = "1/y once · 2 run · 3 project · n deny (with reason) · tab type a message · esc interrupt";

export function createApprovals(ctx: RenderContext): ApprovalsView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0 });
  const render = (asks: OpenAsk[], denyReasonMode: boolean): void => {
    clearChildren(node);
    if (denyReasonMode) {
      node.add(new TextRenderable(ctx, { content: "deny reason: type it and press enter, or esc to deny without one", fg: "red" }));
      return;
    }
    const ask = asks[0];
    if (!ask) return;
    const title = sanitizeText(ask.title || ask.tool || ask.kind);
    const head = new BoxRenderable(ctx, { flexDirection: "column", border: true, title: `approval · ${sanitizeText(ask.kind)}${ask.tool ? ` · ${sanitizeText(ask.tool)}` : ""}`, flexShrink: 0 });
    head.add(new TextRenderable(ctx, { content: title }));
    if (ask.kind !== "ask_user" && ask.argHash !== undefined) head.add(new TextRenderable(ctx, { content: HINTS, fg: "gray" }));
    node.add(head);
    if (ask.kind === "ask_user" || ask.argHash === undefined) {
      const lines = (ask.choices ?? []).map((c, i) => `${i + 1}. ${sanitizeText(c)}`);
      lines.push(lines.length > 0 ? "press a number, or type an answer and press enter" : "type an answer and press enter");
      node.add(new TextRenderable(ctx, { content: lines.join("\n") }));
      return;
    }
    const diff = ask.diffPreview ? sanitizeText(ask.diffPreview) : "";
    if (diff) node.add(new DiffRenderable(ctx, { diff, view: "unified", showLineNumbers: false, height: 10 }));
  };
  return { node, render };
}
