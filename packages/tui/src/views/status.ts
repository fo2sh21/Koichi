import { BoxRenderable, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { Snapshot } from "../store.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface StatusView {
  node: BoxRenderable;
  render(snap: Snapshot, width: number, extra?: string): void;
}

const STATE_LABEL: Record<string, string> = {
  idle: "ready",
  starting: "starting…",
  running: "working…",
  waiting: "waiting for you",
};

const flat = (text: string): string => sanitizeText(text).replace(/\s+/g, " ").trim();

function fit(text: string, width: number): string {
  if (width <= 1) return "";
  return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`;
}

function folderName(root: string | undefined): string | undefined {
  if (!root) return undefined;
  const parts = root.split(/[\\/]+/).filter((p) => p.length > 0);
  return parts[parts.length - 1];
}

export function statusText(snap: Snapshot, width: number, extra?: string): { left: string; right: string } {
  const state = STATE_LABEL[snap.turnState] ?? snap.turnState;
  const left = [state, snap.mode, snap.model ?? "default model", snap.effort ? `effort ${snap.effort}` : undefined, extra]
    .filter((p): p is string => typeof p === "string" && p.length > 0)
    .map(flat)
    .join(" · ");
  const hint = extra ? undefined : snap.turnState === "idle" ? "/ menu · ? help" : snap.turnState === "waiting" ? "esc interrupt" : "esc interrupt · enter steers";
  const right = [snap.title ? fit(flat(snap.title), 28) : undefined, folderName(snap.projectRoot), typeof snap.costUsd === "number" && snap.costUsd > 0 ? `$${snap.costUsd.toFixed(snap.costUsd < 0.1 ? 4 : 2)}` : undefined, hint]
    .filter((p): p is string => typeof p === "string" && p.length > 0)
    .join(" · ");
  const inner = Math.max(10, width - 2);
  const rightFit = fit(right, Math.max(inner - left.length - 2, Math.min(right.length, Math.floor(inner * 0.3))));
  const leftFit = fit(left, Math.max(0, inner - rightFit.length - 2));
  return { left: leftFit, right: rightFit };
}

export function createStatus(ctx: RenderContext, theme: Theme = DARK_THEME): StatusView {
  const node = new BoxRenderable(ctx, {
    flexDirection: "row",
    justifyContent: "space-between",
    backgroundColor: theme.surface,
    paddingLeft: 1,
    paddingRight: 1,
    flexShrink: 0,
    height: 1,
  });
  const left = new TextRenderable(ctx, { content: "", fg: theme.text, flexShrink: 1 });
  const right = new TextRenderable(ctx, { content: "", fg: theme.muted, flexShrink: 0 });
  node.add(left);
  node.add(right);
  const render = (snap: Snapshot, width: number, extra?: string): void => {
    const t = statusText(snap, width, extra);
    left.content = t.left;
    right.content = t.right;
    left.fg = snap.turnState === "waiting" ? theme.warning : snap.turnState === "idle" ? theme.text : theme.accent;
  };
  return { node, render };
}
