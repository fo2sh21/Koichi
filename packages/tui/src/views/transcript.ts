import { BoxRenderable, MarkdownRenderable, ScrollBoxRenderable, SyntaxStyle, TextRenderable } from "@opentui/core";
import { clearChildren } from "./clear.ts";
import type { RenderContext } from "@opentui/core";
import type { Row } from "../store.ts";
import { sanitizeText } from "../sanitize.ts";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface TranscriptView {
  node: ScrollBoxRenderable;
  render(rows: Row[], opts: TranscriptOptions): void;
}

function prefix(kind: Row["kind"], theme: Theme): { label: string; fg: string } {
  switch (kind) {
    case "user": return { label: "you", fg: theme.user };
    case "assistant": return { label: "koichi", fg: theme.assistant };
    case "reasoning": return { label: "thinking", fg: theme.muted };
    case "tool": return { label: "tool", fg: theme.tool };
    case "verifier": return { label: "verify", fg: theme.warning };
    case "compaction": return { label: "compact", fg: theme.muted };
    case "command-output": return { label: "cmd", fg: theme.accent };
    case "steer": return { label: "steer", fg: theme.user };
    case "error": return { label: "error", fg: theme.error };
  }
}

export interface TranscriptOptions {
  showReasoning: boolean;
  fullOutput: boolean;
}

function tail(text: string, full: boolean): string {
  const lines = text.replace(/\n+$/, "").split("\n");
  if (full || lines.length <= 3) return lines.join("\n");
  return [`… ${lines.length - 3} more lines (ctrl+o)`, ...lines.slice(-3)].join("\n");
}

function commandResult(text: string | undefined): { output: string; exitCode?: number } | null {
  if (text === undefined || !text.startsWith("{")) return null;
  try {
    const v = JSON.parse(text) as Record<string, unknown>;
    if (typeof v["output"] !== "string") return null;
    return { output: v["output"] as string, ...(typeof v["exitCode"] === "number" ? { exitCode: v["exitCode"] as number } : {}) };
  } catch {
    return null;
  }
}

function toolText(row: Extract<Row, { kind: "tool" }>, opts: TranscriptOptions): string {
  const cmd = commandResult(row.output ?? row.summary);
  if (cmd) row = { ...row, output: cmd.output, summary: cmd.output, ...(row.exitCode === undefined && cmd.exitCode !== undefined ? { exitCode: cmd.exitCode } : {}) };
  const state = row.status ?? (row.liveOutput !== undefined && row.tool === "output" ? "live" : "running");
  const exit = row.exitCode !== undefined ? ` · exit ${row.exitCode}` : "";
  const parts = [`${row.tool} ${row.title} · ${state}${exit}`.replace(/\s+·/, " ·")];
  if (row.edit) parts.push(`${row.edit.path} +${row.edit.added} -${row.edit.removed}`);
  else if (row.summary && row.summary !== row.output) parts.push(row.summary);
  const out = row.output ?? row.liveOutput;
  if (out) parts.push(tail(out, opts.fullOutput));
  return parts.join("\n");
}

function rowText(row: Row, opts: TranscriptOptions): string {
  switch (row.kind) {
    case "assistant": return row.text;
    case "reasoning": return opts.showReasoning ? row.text : row.live ? "…" : "(ctrl+t to show)";
    case "tool": return toolText(row, opts);
    case "error": return row.message;
    case "verifier": return row.passed ? `passed ${row.detail}` : `FAILED ${row.detail}`;
    case "compaction": return `compacted ${row.before} -> ${row.after}`;
    default: return row.text;
  }
}

export function createTranscript(ctx: RenderContext, theme: Theme = DARK_THEME): TranscriptView {
  const style = SyntaxStyle.fromStyles({ default: { fg: theme.markdownFg } }, ctx.nativeScene);
  const node = new ScrollBoxRenderable(ctx, { flexGrow: 1, stickyScroll: true, stickyStart: "bottom" });
  const render = (rows: Row[], opts: TranscriptOptions): void => {
    clearChildren(node);
    for (const row of rows) {
      const text = sanitizeText(rowText(row, opts));
      if (row.kind === "assistant") {
        const md = new MarkdownRenderable(ctx, { content: text || " ", streaming: row.live === true, syntaxStyle: style });
        node.add(md);
        continue;
      }
      const { label, fg } = prefix(row.kind, theme);
      const wrap = new BoxRenderable(ctx, { flexDirection: "row" });
      wrap.add(new TextRenderable(ctx, { content: `${label}: `, fg }));
      wrap.add(new TextRenderable(ctx, { content: text, fg: theme.text }));
      node.add(wrap);
    }
  };
  return { node, render };
}
