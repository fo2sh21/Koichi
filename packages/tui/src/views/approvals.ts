import { BoxRenderable, DiffRenderable, TextRenderable } from "@opentui/core";
import { clearChildren } from "./clear.ts";
import type { RenderContext } from "@opentui/core";
import type { OpenAsk } from "../store.ts";
import { askChoices, isUserAsk, type AskViewState } from "../asks.ts";
import { reviewReasonLines, DIFF_PREVIEW_MAX_LINES } from "../review.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface ApprovalsView {
  node: BoxRenderable;
  render(asks: OpenAsk[], state: AskViewState): void;
}

const KIND_TITLE: Record<string, string> = {
  tool: "approval needed",
  amendment: "approval needed",
  plan: "plan approval",
  verification: "unverified result",
  ask_user: "question",
};

export function createApprovals(ctx: RenderContext, theme: Theme = DARK_THEME): ApprovalsView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0 });
  let last = "";
  const render = (asks: OpenAsk[], state: AskViewState): void => {
    const ask = asks[0];
    const key = JSON.stringify([ask ?? null, asks.length, state]);
    if (key === last) return;
    last = key;
    clearChildren(node);
    if (!ask) return;
    const badge = asks.length > 1 ? ` · 1 of ${asks.length}` : "";
    const user = isUserAsk(ask);
    const box = new BoxRenderable(ctx, {
      flexDirection: "column",
      border: true,
      borderColor: state.denyMode ? theme.error : user ? theme.accent : theme.warning,
      title: `${KIND_TITLE[ask.kind] ?? sanitizeText(ask.kind)}${ask.tool ? ` · ${sanitizeText(ask.tool)}` : ""}${badge}`,
      paddingLeft: 1,
      paddingRight: 1,
      flexShrink: 0,
    });
    box.add(new TextRenderable(ctx, { content: sanitizeText(ask.title || ask.tool || ask.kind), fg: theme.text }));
    if (ask.reviewReason !== undefined) {
      for (const line of reviewReasonLines(ask.reviewReason)) {
        box.add(new TextRenderable(ctx, { content: sanitizeText(line), fg: theme.muted }));
      }
    }
    if (!user && ask.diffPreview) {
      const total = ask.diffPreview.split("\n").length;
      box.add(new DiffRenderable(ctx, { diff: sanitizeText(ask.diffPreview), view: "unified", showLineNumbers: false, height: Math.min(DIFF_PREVIEW_MAX_LINES, total) }));
      if (total > DIFF_PREVIEW_MAX_LINES) box.add(new TextRenderable(ctx, { content: `... diff truncated (${total - DIFF_PREVIEW_MAX_LINES} more lines, v to view)`, fg: theme.muted }));
    }
    if (user) {
      const lines = (ask.choices ?? []).map((c, i) => `${i + 1}. ${sanitizeText(c)}`);
      lines.push(lines.length > 0 ? "press a number, or type an answer and press enter" : "type your answer and press enter");
      box.add(new TextRenderable(ctx, { content: lines.join("\n"), fg: theme.text }));
    } else if (state.denyMode) {
      box.add(new TextRenderable(ctx, { content: "deny: type a reason or new instructions and press enter · esc denies without one", fg: theme.error }));
    } else {
      const choices = askChoices(ask);
      const lines = choices.map((c, i) => {
        const on = !state.typing && i === state.selected;
        return { content: `${on ? "❯" : " "} ${c.key}. ${c.label}`, fg: on ? theme.selectionFg : theme.text };
      });
      for (const l of lines) box.add(new TextRenderable(ctx, l));
      const keys = choices.map((c) => c.key).join("/");
      const extra = `${state.needsView ? " · v view full" : ""}${state.confirmPending ? " · press again to confirm" : ""}`;
      const hint = ask.kind === "verification"
        ? `↑↓ enter or ${keys}${extra} · esc interrupt`
        : state.typing
          ? "typing: enter denies with your message as instructions · tab back to the choices"
          : `↑↓ enter or ${keys} · y allow once · n deny with a reason${extra} · tab type instructions · esc interrupt`;
      box.add(new TextRenderable(ctx, { content: hint, fg: theme.muted }));
    }
    if (state.busy) box.add(new TextRenderable(ctx, { content: "sending…", fg: theme.muted }));
    if (state.error) box.add(new TextRenderable(ctx, { content: sanitizeText(state.error), fg: theme.error }));
    node.add(box);
  };
  return { node, render };
}
