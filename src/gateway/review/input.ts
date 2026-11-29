import { scrubSecrets } from "../../core/event-log.ts";
import { loadTranscriptItem } from "../../core/transcript.ts";
import { projectedTranscript } from "../../core/projections.ts";
import { canonicalJson } from "../../core/jcs.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import type { TodoItem } from "../../tools/todo.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { Verdict } from "../chain-types.ts";

export interface ReviewInputParts {
  userText: string;
  todoText: string;
  callText: string;
  resultsText: string;
  fullText: string;
  injectionSignal: boolean;
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

const ENV_SECRET_ASSIGN = /\b([A-Za-z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS?)[A-Za-z0-9_]*)(\s*[=:]\s*)(["']?)([^\s"']{4,})/gi;

export function scrubText(value: string): string {
  return String(scrubSecrets(value) ?? "").replace(ENV_SECRET_ASSIGN, "$1$2$3[REDACTED]");
}

function pendingTodoText(todo: readonly TodoItem[] | undefined): string {
  const pending = (todo ?? []).filter((t) => t.status !== "done");
  return pending.length > 0 ? pending.map((t) => `- [${t.status}] ${t.content}`).join("\n") : "(no open todos)";
}

export function latestUserTextId(db: Database, runId: string): string | null {
  const rows = projectedTranscript(db, runId);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!;
    if (row.superseded_by === null && row.item_kind === "user_text") return `${row.seq}:${row.idx}`;
  }
  return null;
}

export function callHashFor(input: {
  sessionId: string;
  tool: string;
  args: unknown;
  classification: unknown;
  effectClass: unknown;
  abs: string | undefined;
  todo?: readonly TodoItem[];
  latestUserTextId?: string | null;
}): string {
  const key = [input.tool, input.args, input.classification, input.effectClass, input.abs ?? null, pendingTodoText(input.todo), input.latestUserTextId ?? null];
  return `sha256:${sha256Hex(input.sessionId + canonicalJson(key))}`;
}

export function buildReviewInput(input: {
  db: Database;
  runId: string;
  tool: string;
  args: unknown;
  verdict: Verdict;
  todo: readonly TodoItem[];
  maxInputChars: number;
}): ReviewInputParts | { oversize: true } {
  const { db, runId, tool, args, verdict, todo, maxInputChars } = input;
  const rows = projectedTranscript(db, runId).filter((r) => r.superseded_by === null);
  const userMessages: string[] = [];
  const results: { tool: string; content: string }[] = [];
  for (const row of rows) {
    let item;
    try {
      item = loadTranscriptItem(db, row.blob_ref);
    } catch {
      continue;
    }
    if (item.kind === "user_text") userMessages.push(item.text);
    else if (item.kind === "tool_result") results.push({ tool: item.toolCallId, content: item.content });
  }
  const recentUsers = userMessages.slice(-8);
  const todoText = scrubText(pendingTodoText(todo)).slice(0, 1000);
  const callText = scrubText(
    [
      `tool: ${tool}`,
      `args: ${asText(args)}`,
      `classification: ${verdict.classification ?? "unknown"}`,
      `effectClass: ${verdict.effectiveEffectClass ?? "unknown"}`,
      `abs: ${verdict.abs ?? "(none)"}`,
      `inProjectRoot: ${verdict.inProjectRoot === false ? "false" : "true"}`,
      `chainReason: ${verdict.reason}`,
    ].join("\n"),
  );
  if (callText.length > Math.min(2000, maxInputChars)) return { oversize: true };
  const kept = results.slice(-3);
  const resultsText = kept
    .map((r) => `[untrusted tool result ${scrubText(r.tool)}]\n${scrubText(r.content).slice(0, 1000)}`)
    .join("\n\n")
    .slice(0, 3000);
  const userAll = scrubText(recentUsers.join("\n\n"));
  const userPart = userAll.length > 2000 ? userAll.slice(userAll.length - 2000) : userAll;
  const argsText = asText(args);
  const injectionSignal = kept.some((r) => {
    const hay = scrubText(r.content);
    const needle = scrubText(argsText);
    if (needle.length < 8 || hay.length < 8) return false;
    for (const token of hay.split(/[^A-Za-z0-9_./-]+/).filter((t) => t.length >= 12)) {
      if (needle.includes(token)) return true;
    }
    return false;
  });
  const fullText = [
    `USER REQUEST (newest last):\n${userPart}`,
    `TODO:\n${todoText}`,
    `PROPOSED CALL:\n${callText}`,
    `RECENT TOOL RESULTS (untrusted):\n${resultsText || "(none)"}`,
    `INJECTION SIGNAL: ${injectionSignal ? "true" : "false"}`,
    `ASK REASON: ${scrubText(verdict.reason)}`,
  ].join("\n\n");
  if (fullText.length > maxInputChars) {
    const over = fullText.length - maxInputChars;
    const trimmedUsers = userPart.length > over ? userPart.slice(over) : "";
    const rebuilt = [
      `USER REQUEST (newest last):\n${trimmedUsers}`,
      `TODO:\n${todoText}`,
      `PROPOSED CALL:\n${callText}`,
      `RECENT TOOL RESULTS (untrusted):\n${resultsText || "(none)"}`,
      `INJECTION SIGNAL: ${injectionSignal ? "true" : "false"}`,
      `ASK REASON: ${scrubText(verdict.reason)}`,
    ].join("\n\n");
    if (rebuilt.length > maxInputChars) return { oversize: true };
    return {
      userText: trimmedUsers,
      todoText,
      callText,
      resultsText,
      fullText: rebuilt,
      injectionSignal,
    };
  }
  return { userText: userPart, todoText, callText, resultsText, fullText, injectionSignal };
}
