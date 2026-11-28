import { BoxRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import { sanitizeText } from "../sanitize.ts";
import type { TuiSnapshot } from "../store.ts";
import { DARK_THEME, type Theme } from "../theme.ts";
import { lineRenderer, type Line } from "./clear.ts";
import type { TranscriptOptions, TranscriptView } from "./transcript.ts";

export interface WelcomeInfo {
  projectRoot: string;
  gitRepo: boolean;
  model?: string;
  effort?: string;
  sessionCount: number | null;
  width: number;
}

export interface WelcomeView {
  node: BoxRenderable;
  render(info: WelcomeInfo | null): void;
}

function fitOne(text: string, width: number): string {
  const clean = sanitizeText(text).replace(/\s+/g, " ").trim();
  if (width <= 1 || clean.length <= width) return clean;
  return `${clean.slice(0, Math.max(0, width - 1))}…`;
}

export function welcomeLines(info: WelcomeInfo, theme: Theme = DARK_THEME): Line[] {
  const w = Math.max(10, info.width - 2);
  const lines: Line[] = [{ content: fitOne("koichi", w), fg: theme.accent }];
  lines.push({ content: fitOne(info.projectRoot, w), fg: theme.text });
  lines.push({ content: fitOne(info.gitRepo ? "git repo" : "not a git repo", w), fg: theme.muted });
  lines.push({
    content: fitOne(
      info.model ? `model: ${info.model}${info.effort ? ` · effort ${info.effort}` : ""}` : "model: none yet · ctrl+p to pick",
      w,
    ),
    fg: theme.text,
  });
  if (info.sessionCount !== null && info.sessionCount > 0) {
    lines.push({
      content: fitOne(
        `${info.sessionCount} earlier session${info.sessionCount === 1 ? "" : "s"} in this folder · ctrl+s`,
        w,
      ),
      fg: theme.text,
    });
  }
  lines.push({ content: fitOne("enter send · / commands · ctrl+p model · ctrl+s sessions · ? help", w), fg: theme.muted });
  return lines;
}

export function createWelcome(ctx: RenderContext, theme: Theme = DARK_THEME): WelcomeView {
  const node = new BoxRenderable(ctx, {
    flexDirection: "column",
    flexGrow: 1,
    paddingLeft: 1,
    paddingTop: 1,
    flexShrink: 0,
    visible: false,
  });
  const draw = lineRenderer(ctx, node);
  const render = (info: WelcomeInfo | null): void => {
    node.visible = info !== null;
    draw(info ? welcomeLines(info, theme) : []);
  };
  return { node, render };
}

const fs = process.getBuiltinModule("node:fs");
const path = process.getBuiltinModule("node:path");

export function isGitRepoDir(startDir: string): boolean {
  let dir = startDir;
  for (;;) {
    try {
      if (fs.existsSync(path.join(dir, ".git"))) return true;
    } catch {
      return false;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

export function renderMainPane(transcript: TranscriptView, welcome: WelcomeView, draft: boolean, snap: TuiSnapshot, view: TranscriptOptions, width: number, sessionCount: number | null): void {
  if (draft && snap.rows.length === 0) {
    transcript.node.visible = false;
    const root = snap.projectRoot ?? process.cwd();
    welcome.render({ projectRoot: root, gitRepo: isGitRepoDir(root), model: snap.model, effort: snap.effort, sessionCount, width });
    return;
  }
  welcome.render(null);
  transcript.node.visible = true;
  transcript.render(snap.rows, { ...view, width });
}
