import { BoxRenderable, MarkdownRenderable, ScrollBoxRenderable, SyntaxStyle, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { Row } from "../store.ts";
import { sanitizeText } from "../sanitize.ts";

export interface TranscriptView {
  node: ScrollBoxRenderable;
  render(rows: Row[]): void;
}

function prefix(kind: Row["kind"]): { label: string; fg: string } {
  switch (kind) {
    case "user": return { label: "you", fg: "cyan" };
    case "assistant": return { label: "koichi", fg: "green" };
    case "reasoning": return { label: "thinking", fg: "gray" };
    case "tool": return { label: "tool", fg: "yellow" };
    case "verifier": return { label: "verify", fg: "magenta" };
    case "compaction": return { label: "compact", fg: "gray" };
    case "command-output": return { label: "cmd", fg: "blue" };
    case "steer": return { label: "steer", fg: "cyan" };
    case "error": return { label: "error", fg: "red" };
  }
}

function toolText(row: Extract<Row, { kind: "tool" }>): string {
  const head = `${row.tool} ${row.status ?? "running"}: ${row.summary ?? row.title}`;
  const out = row.output ? `\n${row.output}` : "";
  const edit = row.edit ? `\nedit ${row.edit.path} (+${row.edit.added} -${row.edit.removed})` : "";
  return head + out + edit;
}

function rowText(row: Row): string {
  switch (row.kind) {
    case "assistant": return row.text;
    case "tool": return toolText(row);
    case "error": return row.message;
    case "verifier": return row.detail;
    case "compaction": return `compacted ${row.before} -> ${row.after}`;
    default: return row.text;
  }
}

export function createTranscript(ctx: RenderContext): TranscriptView {
  const style = SyntaxStyle.fromStyles({ default: { fg: "#e0e0e0" } }, ctx.nativeScene);
  const node = new ScrollBoxRenderable(ctx, { flexGrow: 1, stickyScroll: true, stickyStart: "bottom" });
  const render = (rows: Row[]): void => {
    for (const child of node.getChildren()) node.remove(child);
    for (const row of rows) {
      const text = sanitizeText(rowText(row));
      if (row.kind === "assistant") {
        const md = new MarkdownRenderable(ctx, { content: text || " ", streaming: row.live === true, syntaxStyle: style });
        node.add(md);
        continue;
      }
      const { label, fg } = prefix(row.kind);
      const wrap = new BoxRenderable(ctx, { flexDirection: "row" });
      wrap.add(new TextRenderable(ctx, { content: `${label}: `, fg }));
      wrap.add(new TextRenderable(ctx, { content: text }));
      node.add(wrap);
    }
  };
  return { node, render };
}
