import { BoxRenderable, TextareaRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface InputView {
  container: BoxRenderable;
  node: TextareaRenderable;
  focus(): void;
  clear(): void;
}

export function createInput(ctx: RenderContext, onSubmit: (text: string) => void, theme: Theme = DARK_THEME): InputView {
  const container = new BoxRenderable(ctx, {
    flexDirection: "row",
    border: true,
    borderColor: theme.border,
    paddingLeft: 1,
    paddingRight: 1,
    flexShrink: 0,
  });
  container.add(new TextRenderable(ctx, { content: "❯ ", fg: theme.accent, flexShrink: 0 }));
  let node!: TextareaRenderable;
  node = new TextareaRenderable(ctx, {
    placeholder: "message (enter send, shift+enter newline)",
    flexGrow: 1,
    maxHeight: 8,
    textColor: theme.text,
    focusedTextColor: theme.text,
    placeholderColor: theme.muted,
    keyBindings: [
      { name: "return", action: "submit" },
      { name: "return", shift: true, action: "newline" },
      { name: "return", meta: true, action: "newline" },
      { name: "j", ctrl: true, action: "newline" },
    ],
    onSubmit: () => onSubmit(node.plainText),
  });
  container.add(node);
  return {
    container,
    node,
    focus: () => {
      container.borderColor = theme.borderFocus;
      node.focus();
    },
    clear: () => node.setText(""),
  };
}
