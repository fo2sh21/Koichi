import { BoxRenderable, DiffRenderable, TextRenderable } from "@opentui/core";
import { clearChildren } from "./clear.ts";
import type { RenderContext } from "@opentui/core";
import type { OpenAsk } from "../store.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface ApprovalsView {
  node: BoxRenderable;
  render(asks: OpenAsk[], denyReasonMode: boolean): void;
}

const HINTS = "1/y once · 2 run · 3 project · n deny (with reason) · tab type a message · esc interrupt";

export function createApprovals(ctx: RenderContext, theme: Theme = DARK_THEME): ApprovalsView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0 });
  const render = (asks: OpenAsk[], denyReasonMode: boolean): void => {
    clearChildren(node);
    if (denyReasonMode) {
      const box = new BoxRenderable(ctx, { flexDirection: "column", border: true, borderColor: theme.error, title: "deny reason", flexShrink: 0 });
      box.add(new TextRenderable(ctx, { content: "deny reason: type it and press enter, or esc to deny without one", fg: theme.error }));
      node.add(box);
      return;
    }
    const ask = asks[0];
    if (!ask) return;
    const title = sanitizeText(ask.title || ask.tool || ask.kind);
    const badge = asks.length > 1 ? ` (1 of ${asks.length})` : "";
    const head = new BoxRenderable(ctx, { flexDirection: "column", border: true, borderColor: theme.warning, title: `approval · ${sanitizeText(ask.kind)}${ask.tool ? ` · ${sanitizeText(ask.tool)}` : ""}${badge}`, flexShrink: 0 });
    head.add(new TextRenderable(ctx, { content: title, fg: theme.text }));
    if (ask.kind !== "ask_user" && ask.argHash !== undefined) head.add(new TextRenderable(ctx, { content: HINTS, fg: theme.muted }));
    node.add(head);
    if (ask.kind === "ask_user" || ask.argHash === undefined) {
      const lines = (ask.choices ?? []).map((c, i) => `${i + 1}. ${sanitizeText(c)}`);
      lines.push(lines.length > 0 ? "press a number, or type an answer and press enter" : "type an answer and press enter");
      node.add(new TextRenderable(ctx, { content: lines.join("\n"), fg: theme.text }));
      return;
    }
    const diff = ask.diffPreview ? sanitizeText(ask.diffPreview) : "";
    if (diff) node.add(new DiffRenderable(ctx, { diff, view: "unified", showLineNumbers: false, height: 10 }));
  };
  return { node, render };
}
