import { BoxRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface BannerView {
  node: BoxRenderable;
  render(mode?: string): void;
}

export function createBanner(ctx: RenderContext, theme: Theme = DARK_THEME): BannerView {
  const node = new BoxRenderable(ctx, {
    flexDirection: "row",
    backgroundColor: theme.autoBannerBg,
    paddingLeft: 1,
    paddingRight: 1,
    flexShrink: 0,
    visible: false,
  });
  node.add(new TextRenderable(ctx, {
    content: "AUTO MODE · tools approved automatically within kernel policy",
    fg: theme.autoBannerFg,
  }));
  const render = (mode?: string): void => {
    node.visible = mode === "auto";
  };
  return { node, render };
}
