import type { GovernorConfig } from "./governor.ts";
import { triggerForLabel } from "../core/checkpoint-columns.ts";

export const BREAK_POINT_MARGIN = 0.1;

export function breakPointCap(cfg: GovernorConfig): number | undefined {
  if (cfg.effectiveWindow === undefined || cfg.soonTokens === undefined || cfg.nowTokens === undefined) return undefined;
  return Math.min(cfg.nowTokens - 1, cfg.soonTokens + Math.floor(BREAK_POINT_MARGIN * cfg.effectiveWindow));
}

export interface BreakPointRow {
  seq: number;
  kind: string;
  payload: string;
}

export interface FoundBoundary {
  kind: string;
  seq: number;
}

export interface TodoSnapshot {
  content: string;
  status: string;
}

function parseObject(payload: string): Record<string, unknown> {
  try {
    const v = JSON.parse(payload) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function argsOf(p: Record<string, unknown>): Record<string, unknown> {
  const args = p["args"];
  return typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
}

function todoItemsOf(p: Record<string, unknown>): TodoSnapshot[] | undefined {
  const items = argsOf(p)["items"];
  if (!Array.isArray(items)) return undefined;
  const out: TodoSnapshot[] = [];
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const content = (item as { content?: unknown }).content;
    const status = (item as { status?: unknown }).status;
    if (typeof content === "string" && typeof status === "string") out.push({ content, status });
  }
  return out;
}

function commandOf(p: Record<string, unknown>): string | undefined {
  const args = argsOf(p);
  const command = args["command"] ?? args["cmd"];
  return typeof command === "string" ? command : undefined;
}

function isGitCommitCommand(command: string): boolean {
  const parts = command.split(/&&|\|\||;|\n/);
  return parts.some((part) => /^\s*git(\s+-[^\s]+(\s+[^\s-][^\s]*)?)*\s+commit\b/.test(part));
}

function exitCodeOf(p: Record<string, unknown>): number | undefined {
  const output = p["output"];
  const fromOutput = typeof output === "object" && output !== null ? (output as { exitCode?: unknown }).exitCode : undefined;
  const code = typeof fromOutput === "number" ? fromOutput : p["exitCode"];
  return typeof code === "number" ? code : undefined;
}

function isCompleted(status: string): boolean {
  return status === "completed" || status === "done";
}

export function findBoundary(rows: readonly BreakPointRow[], previousTodo?: readonly TodoSnapshot[]): FoundBoundary | null {
  const done = new Set<string>();
  for (const item of previousTodo ?? []) if (isCompleted(item.status)) done.add(item.content);
  let lastTodo: TodoSnapshot[] | undefined;
  let lastCommand: string | undefined;
  let lastTool: string | undefined;
  for (const row of rows) {
    if (row.kind === "tool.proposed") {
      const p = parseObject(row.payload);
      if (typeof p["tool"] === "string") lastTool = p["tool"];
      if (p["tool"] === "todo") lastTodo = todoItemsOf(p);
      else if (p["tool"] === "run_cmd") lastCommand = commandOf(p);
      continue;
    }
    if (row.kind === "tool.result") {
      const p = parseObject(row.payload);
      const tool = typeof p["tool"] === "string" ? p["tool"] : lastTool;
      if (tool === "todo" && lastTodo !== undefined) {
        const items = lastTodo;
        lastTodo = undefined;
        if (p["ok"] === false || typeof p["error"] === "string") continue;
        const fresh = items.filter((i) => isCompleted(i.status) && !done.has(i.content));
        if (fresh.length > 0) return { kind: "todo", seq: row.seq };
        for (const i of items) if (isCompleted(i.status)) done.add(i.content);
      } else if (tool === "run_cmd" && lastCommand !== undefined) {
        const command = lastCommand;
        lastCommand = undefined;
        if (p["ok"] !== false && typeof p["error"] !== "string" && isGitCommitCommand(command) && exitCodeOf(p) === 0) {
          return { kind: "run_cmd", seq: row.seq };
        }
      }
      continue;
    }
    if (row.kind === "checkpoint.created") {
      const label = parseObject(row.payload)["label"];
      if (typeof label === "string" && triggerForLabel(label) === "NAMED") return { kind: "checkpoint.created", seq: row.seq };
      continue;
    }
    if (row.kind === "verifier.passed") return { kind: "verifier.passed", seq: row.seq };
    if (row.kind === "model.turn") {
      const p = parseObject(row.payload);
      if (p["proposalCount"] === 0 && (p["brokenCallCount"] ?? 0) === 0) return { kind: "model.turn", seq: row.seq };
    }
  }
  return null;
}
