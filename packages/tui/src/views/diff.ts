import { BoxRenderable, DiffRenderable, ScrollBoxRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import { buildUnifiedDiff } from "../diff.ts";
import { fileLabel, type DiffViewer } from "../diffviewer.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";
import { clearChildren } from "./clear.ts";

const HINTS = "1 all 2 staged 3 unstaged 4 untracked 5 turn · j/k file · n/p hunk · pgup/pgdn · esc";

export interface DiffOverlayView {
  node: BoxRenderable;
  render(viewer: DiffViewer, width: number, height: number): void;
  scroll(action: "hunk-next" | "hunk-prev" | "page-up" | "page-down"): void;
}

export function createDiffOverlay(ctx: RenderContext, theme: Theme = DARK_THEME): DiffOverlayView {
  const node = new BoxRenderable(ctx, { flexDirection: "column", flexShrink: 0, border: true, borderColor: theme.border, title: "diff" });
  let lastKey = "";
  let body: ScrollBoxRenderable | null = null;
  let diffNode: DiffRenderable | null = null;
  let hunk = -1;
  let pageRows = 10;

  const render = (viewer: DiffViewer, width: number, height: number): void => {
    const key = `${viewer.open}:${viewer.version}:${width}:${height}`;
    if (key === lastKey) return;
    lastKey = key;
    clearChildren(node);
    body = null;
    diffNode = null;
    hunk = -1;
    node.visible = viewer.open;
    if (!viewer.open) {
      node.height = "auto";
      return;
    }
    const boxHeight = Math.max(8, height - 6);
    pageRows = Math.max(1, boxHeight - 5);
    node.height = boxHeight;
    node.title = `diff · ${viewer.source}`;
    node.add(new TextRenderable(ctx, { content: HINTS, fg: theme.muted }));
    if (viewer.loading) {
      node.add(new TextRenderable(ctx, { content: "loading diff…", fg: theme.muted }));
      return;
    }
    if (viewer.error !== null) {
      node.add(new TextRenderable(ctx, { content: `diff failed: ${sanitizeText(viewer.error)}`, fg: theme.error }));
      return;
    }
    if (viewer.files.length === 0) {
      node.add(new TextRenderable(ctx, { content: "no changes", fg: theme.muted }));
      return;
    }
    const narrow = width < 100;
    const content = new BoxRenderable(ctx, { flexDirection: narrow ? "column" : "row", flexGrow: 1 });
    const list = new BoxRenderable(ctx, {
      flexDirection: "column",
      flexShrink: 0,
      ...(narrow ? { maxHeight: Math.min(viewer.files.length, 6) } : { width: Math.min(40, Math.floor(width / 3)) }),
    });
    const start = Math.max(0, Math.min(viewer.selected - 2, viewer.files.length - 6));
    viewer.files.slice(start, start + (narrow ? 6 : pageRows)).forEach((file, i) => {
      const index = start + i;
      const selected = index === viewer.selected;
      list.add(new TextRenderable(ctx, {
        content: `${selected ? "> " : "  "}${sanitizeText(fileLabel(file)).replace(/\n/g, " ")}`,
        fg: selected ? theme.selectionFg : theme.text,
        wrapMode: "none",
      }));
    });
    content.add(list);
    const file = viewer.current();
    body = new ScrollBoxRenderable(ctx, { flexGrow: 1, scrollY: true });
    if (file?.tooLarge) {
      body.add(new TextRenderable(ctx, { content: "Changed, but the file or whole diff is too large to show here.", fg: theme.muted }));
    } else if (file !== null) {
      diffNode = new DiffRenderable(ctx, { diff: buildUnifiedDiff([file]), view: "unified", showLineNumbers: false, width: "100%" });
      body.add(diffNode);
    }
    content.add(body);
    node.add(content);
  };

  const scroll = (action: "hunk-next" | "hunk-prev" | "page-up" | "page-down"): void => {
    if (body === null) return;
    if (action === "page-up" || action === "page-down") {
      body.scrollBy(action === "page-up" ? -pageRows : pageRows);
      return;
    }
    const offsets = diffNode?.getHunkRowOffsets() ?? [];
    if (offsets.length === 0) return;
    hunk = action === "hunk-next" ? Math.min(hunk + 1, offsets.length - 1) : Math.max(hunk - 1, 0);
    body.scrollTo(offsets[hunk]!);
  };

  return { node, render, scroll };
}
