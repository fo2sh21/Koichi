import { TextareaRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface InputView {
  node: TextareaRenderable;
  focus(): void;
  clear(): void;
}

export function createInput(ctx: RenderContext, onSubmit: (text: string) => void, theme: Theme = DARK_THEME): InputView {
  let node!: TextareaRenderable;
  node = new TextareaRenderable(ctx, {
    placeholder: "message (enter send, shift+enter newline)",
    flexShrink: 0,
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
  return {
    node,
    focus: () => node.focus(),
    clear: () => node.setText(""),
  };
}
