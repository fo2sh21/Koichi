import { BoxRenderable, MarkdownRenderable, ScrollBoxRenderable, SyntaxStyle, TextRenderable } from "@opentui/core";
import type { RenderContext } from "@opentui/core";
import type { Row } from "../store.ts";
import { sanitizeText } from "../sanitize.ts";
import { reviewLine } from "../review.ts";
import { prettyToolResult } from "./tool-pretty.ts";
import { splitUnverified } from "./unverified.ts";
import { DARK_THEME, type Theme } from "../theme.ts";

export interface TranscriptView {
  node: ScrollBoxRenderable;
  render(rows: Row[], opts: TranscriptOptions): void;
}

export interface TranscriptOptions {
  showReasoning: boolean;
  fullOutput: boolean;
  width?: number;
}

interface CachedEntry {
  key: string;
  sig: string;
  node: BoxRenderable | MarkdownRenderable;
}

function prefix(row: Row, theme: Theme): { label: string; fg: string; textFg?: string } {
  switch (row.kind) {
    case "user": return row.pending ? { label: "┃ you", fg: theme.user, textFg: theme.muted } : { label: "┃ you", fg: theme.user };
    case "assistant": return { label: "koichi", fg: theme.assistant };
    case "reasoning": return { label: "thinking", fg: theme.muted, textFg: theme.muted };
    case "tool": return { label: "tool", fg: theme.tool };
    case "verifier": return row.passed
      ? { label: "verify", fg: theme.success, textFg: theme.success }
      : { label: "verify", fg: theme.error, textFg: theme.error };
    case "compaction": return { label: "compact", fg: theme.muted, textFg: theme.muted };
    case "command-output": return { label: row.name ? `cmd (${sanitizeText(row.name)})` : "cmd", fg: theme.accent };
    case "steer": return { label: "steer", fg: theme.user };
    case "note": return { label: "note", fg: theme.muted, textFg: theme.muted };
    case "error": return { label: "error", fg: theme.error, textFg: theme.error };
  }
}

const MAX_COLLAPSED = 240;

function tail(text: string, full: boolean): string {
  const lines = text.replace(/\n+$/, "").split("\n");
  if (full) return lines.join("\n");
  const more = lines.length - 3;
  const shown = lines.length <= 3 ? lines.join("\n") : [`… ${more} more line${more === 1 ? "" : "s"} (ctrl+o)`, ...lines.slice(-3)].join("\n");
  return shown.length <= MAX_COLLAPSED ? shown : `${shown.slice(0, MAX_COLLAPSED)}… (ctrl+o for all)`;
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

interface ToolBodyLine {
  text: string;
  dim: boolean;
}

interface ToolSegments {
  main: string;
  exit: string;
  exitWarn: boolean;
  lines: ToolBodyLine[];
}

function clipReason(text: string, width: number | undefined): string {
  const flat = (text.split("\n")[0] ?? "").replace(/\s+/g, " ").trim();
  const budget = Math.max(16, (width ?? 80) - 16);
  return flat.length > budget ? `${flat.slice(0, Math.max(0, budget - 1))}…` : flat;
}

function toolSegments(row: Extract<Row, { kind: "tool" }>, opts: TranscriptOptions): ToolSegments {
  const cmd = commandResult(row.output ?? row.summary);
  if (cmd) row = { ...row, output: cmd.output, summary: cmd.output, ...(row.exitCode === undefined && cmd.exitCode !== undefined ? { exitCode: cmd.exitCode } : {}) };
  const pretty = cmd ? null : prettyToolResult(row.tool, row.output ?? row.summary);
  if (pretty) row = { ...row, summary: pretty.summary, output: pretty.body ?? pretty.summary };
  const name = row.title.length === 0 || row.title === row.tool ? row.tool : `${row.tool} ${row.title}`;
  const state = row.status ?? (row.liveOutput !== undefined && row.tool === "output" ? "live" : "running");
  const lines: ToolBodyLine[] = [];
  if (row.status === "denied" && row.deniedReason !== undefined && row.deniedReason.length > 0) {
    lines.push({ text: `denied: ${clipReason(row.deniedReason, opts.width)}`, dim: true });
  }
  if (row.review !== undefined) lines.push({ text: reviewLine(row.review), dim: false });
  if (row.edit) lines.push({ text: `${row.edit.path} +${row.edit.added} -${row.edit.removed}`, dim: false });
  else if (row.summary && row.summary !== row.output) lines.push({ text: row.summary, dim: row.status === "skipped" });
  const out = row.output ?? row.liveOutput;
  if (out && (!row.edit || opts.fullOutput)) lines.push({ text: tail(out, opts.fullOutput), dim: false });
  const showState = !(state === "ok" && row.exitCode !== undefined && row.exitCode !== 0);
  return {
    main: showState ? `${name} · ${state}` : name,
    exit: row.exitCode !== undefined ? ` · exit ${row.exitCode}` : "",
    exitWarn: row.exitCode !== undefined && row.exitCode !== 0,
    lines,
  };
}

function toolText(row: Extract<Row, { kind: "tool" }>, opts: TranscriptOptions): string {
  const seg = toolSegments(row, opts);
  return [`${seg.main}${seg.exit}`, ...seg.lines.map((l) => l.text)].join("\n");
}

function rowText(row: Row, opts: TranscriptOptions): string {
  switch (row.kind) {
    case "assistant": return row.text;
    case "reasoning": return opts.showReasoning ? row.text : row.live ? "…" : "(ctrl+t to show)";
    case "tool": return toolText(row, opts);
    case "error": return row.message;
    case "note": return row.text;
    case "verifier": return row.passed
      ? (row.detail === "verified" ? "passed" : `passed ${row.detail}`)
      : (row.detail === "verification failed" ? "FAILED" : `FAILED ${row.detail}`);
    case "compaction": return `compacted ${row.before} -> ${row.after}`;
    case "user": return row.pending ? `${row.text}  (sending…)` : row.text;
    default: return row.text;
  }
}

function fp(text: string | undefined): string {
  if (text === undefined) return "-";
  return `${text.length}:${text.slice(0, 32)}:${text.slice(-64)}`;
}

function rowSignature(row: Row, opts: TranscriptOptions): string {
  switch (row.kind) {
    case "reasoning": return `r|${row.key}|${row.live}|${opts.showReasoning}|${fp(row.text)}`;
    case "assistant": return `a|${row.key}|${row.live}|${fp(row.text)}`;
    case "tool": return `t|${row.key}|${opts.fullOutput}|${opts.width ?? ""}|${row.tool}|${row.title}|${row.status}|${row.exitCode}|${fp(row.summary)}|${fp(row.output)}|${fp(row.liveOutput)}|${row.edit ? `${row.edit.path}+${row.edit.added}-${row.edit.removed}` : ""}|${row.review ? `${row.review.verdict}:${fp(row.review.reason)}` : ""}|${row.deniedReason ?? ""}`;
    case "user": return `u|${row.key}|${row.pending === true}|${fp(row.text)}`;
    default: return JSON.stringify(row);
  }
}

export function createTranscript(ctx: RenderContext, theme: Theme = DARK_THEME): TranscriptView {
  const style = SyntaxStyle.fromStyles({ default: { fg: theme.markdownFg } }, ctx.nativeScene);
  const node = new ScrollBoxRenderable(ctx, { flexGrow: 1, stickyScroll: true, stickyStart: "bottom" });
  const cache: CachedEntry[] = [];

  const buildToolNode = (row: Extract<Row, { kind: "tool" }>, opts: TranscriptOptions): BoxRenderable => {
    const seg = toolSegments(row, opts);
    const { label, fg } = prefix(row, theme);
    const wrap = new BoxRenderable(ctx, { flexDirection: "row", marginBottom: 1 });
    wrap.add(new TextRenderable(ctx, { content: `${label}: `, fg }));
    const body = new BoxRenderable(ctx, { flexDirection: "column", flexGrow: 1, flexShrink: 1 });
    const head = new BoxRenderable(ctx, { flexDirection: "row" });
    head.add(new TextRenderable(ctx, { content: sanitizeText(seg.main), fg: theme.text }));
    if (seg.exit.length > 0) {
      head.add(new TextRenderable(ctx, { content: sanitizeText(seg.exit), fg: seg.exitWarn ? theme.warning : theme.text }));
    }
    body.add(head);
    for (const line of seg.lines) {
      body.add(new TextRenderable(ctx, { content: sanitizeText(line.text), fg: line.dim ? theme.muted : theme.text }));
    }
    wrap.add(body);
    return wrap;
  };

  const buildRowNode = (row: Row, opts: TranscriptOptions): BoxRenderable | MarkdownRenderable => {
    if (row.kind === "tool") return buildToolNode(row, opts);
    const text = sanitizeText(rowText(row, opts));
    if (row.kind === "assistant") {
      const md = new MarkdownRenderable(ctx, {
        streaming: row.live === true,
        syntaxStyle: style,
        marginBottom: 1,
      });
      if (row.live === true) {
        md.content = text || " ";
        return md;
      }
      const split = splitUnverified(row.text);
      md.content = sanitizeText(split.body) || " ";
      if (split.items === null) return md;
      const wrap = new BoxRenderable(ctx, { flexDirection: "column", marginBottom: 1 });
      wrap.add(md);
      const warn = new BoxRenderable(ctx, {
        flexDirection: "column",
        border: true,
        borderColor: theme.warning,
        paddingLeft: 1,
        paddingRight: 1,
      });
      warn.add(new TextRenderable(ctx, { content: "⚠ not verified", fg: theme.warning }));
      for (const item of split.items) warn.add(new TextRenderable(ctx, { content: sanitizeText(item), fg: theme.text }));
      wrap.add(warn);
      return wrap;
    }
    const { label, fg, textFg } = prefix(row, theme);
    const wrap = new BoxRenderable(ctx, { flexDirection: "row", marginBottom: 1 });
    wrap.add(new TextRenderable(ctx, { content: `${label}: `, fg }));
    wrap.add(new TextRenderable(ctx, { content: text, fg: textFg ?? theme.text }));
    return wrap;
  };

  const render = (rows: Row[], opts: TranscriptOptions): void => {
    const visible = rows.filter((row) => !(row.kind === "verifier" && row.passed && !opts.fullOutput));
    const sigs = visible.map((row) => rowSignature(row, opts));

    let prefixLen = 0;
    while (prefixLen < cache.length && prefixLen < visible.length && cache[prefixLen]!.sig === sigs[prefixLen]) {
      prefixLen++;
    }
    if (prefixLen === cache.length && prefixLen === visible.length) return;

    while (
      prefixLen < cache.length &&
      prefixLen < visible.length &&
      cache[prefixLen]!.key === visible[prefixLen]!.key &&
      visible[prefixLen]!.kind === "assistant" &&
      cache[prefixLen]!.node instanceof MarkdownRenderable
    ) {
      const row = visible[prefixLen] as Extract<Row, { kind: "assistant" }>;
      if (row.live !== true && splitUnverified(row.text).items !== null) break;
      const md = cache[prefixLen]!.node as MarkdownRenderable;
      md.streaming = row.live === true;
      md.content = (row.live === true ? sanitizeText(row.text) : sanitizeText(splitUnverified(row.text).body)) || " ";
      cache[prefixLen]!.sig = sigs[prefixLen]!;
      prefixLen++;
      while (prefixLen < cache.length && prefixLen < visible.length && cache[prefixLen]!.sig === sigs[prefixLen]) {
        prefixLen++;
      }
    }

    if (prefixLen === cache.length && prefixLen === visible.length) return;

    for (let i = cache.length - 1; i >= prefixLen; i--) {
      const removed = cache[i]!;
      node.remove(removed.node);
      removed.node.destroyRecursively();
    }
    cache.length = prefixLen;

    for (let i = prefixLen; i < visible.length; i++) {
      const row = visible[i]!;
      const rowNode = buildRowNode(row, opts);
      node.add(rowNode);
      cache.push({ key: row.key, sig: sigs[i]!, node: rowNode });
    }
  };

  return { node, render };
}
