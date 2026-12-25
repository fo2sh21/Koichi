import { scrubSecrets } from "../../core/event-log.ts";
import { loadTranscriptItem } from "../../core/transcript.ts";
import { projectedTranscript } from "../../core/projections.ts";
import { chainUserMessages, type UserMessage } from "../../context/ledger/quote.ts";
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

const INJECTION_WORD_MIN = 12;

/** True when a tool result contains a long word, path or address that the call also uses and the person did not type. */
function sharesText(args: string, content: string, typed = ""): boolean {
  if (args.length < 8) return false;
  for (const word of new Set(content.split(/[^A-Za-z0-9_./-]+/))) {
    if (word.length >= INJECTION_WORD_MIN && args.includes(word) && !typed.includes(word)) return true;
  }
  return false;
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

// A graph started without a prompt gets "Task: <graph id>", which nobody typed.
export function personMessages(db: Database, runId: string, graphId?: string): UserMessage[] {
  try {
    return chainUserMessages(db, runId).filter((m) => graphId === undefined || m.text !== `Task: ${graphId}`);
  } catch {
    return [];
  }
}

// Seqs restart in every run of a session, so the text is part of the id.
export function latestPersonTextId(messages: readonly UserMessage[]): string | null {
  const last = messages[messages.length - 1];
  return last === undefined ? null : `${last.seq}:${sha256Hex(last.text).slice(0, 16)}`;
}

export function callHashFor(input: {
  sessionId: string;
  tool: string;
  args: unknown;
  classification: unknown;
  effectClass: unknown;
  abs: string | undefined;
  todo?: readonly TodoItem[];
  latestPersonTextId?: string | null;
  evidenceDigest?: string;
}): string {
  const key = [input.tool, input.args, input.classification, input.effectClass, input.abs ?? null, pendingTodoText(input.todo), input.latestPersonTextId ?? null, ...(input.evidenceDigest === undefined ? [] : [input.evidenceDigest])];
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
  /** Look for the call's text in every tool result of the run, also replaced ones, not only the ones shown. */
  scanOlderResults?: boolean;
  person?: readonly UserMessage[];
  shownArgs?: unknown;
}): ReviewInputParts | { oversize: true } {
  const { db, runId, tool, args, verdict, todo, maxInputChars } = input;
  const all = projectedTranscript(db, runId);
  const rows = all.filter((r) => r.superseded_by === null);
  const person = input.person ?? personMessages(db, runId);
  const agentPrompts: string[] = [];
  const results: { tool: string; content: string }[] = [];
  for (const row of rows) {
    let item;
    try {
      item = loadTranscriptItem(db, row.blob_ref);
    } catch {
      continue;
    }
    if (item.kind === "user_text") {
      const text = item.text;
      if (!person.some((m) => m.text.includes(text))) agentPrompts.push(text);
    }
    else if (item.kind === "tool_result") results.push({ tool: item.toolCallId, content: item.content });
  }
  const recentUsers = person.slice(-8).map((m) => m.text);
  const agentText = scrubText(agentPrompts.slice(-2).join("\n\n")).slice(0, 1000);
  const todoText = scrubText(pendingTodoText(todo)).slice(0, 1000);
  const callText = scrubText(
    [
      `tool: ${tool}`,
      `args: ${asText(input.shownArgs ?? args)}`,
      `classification: ${asText(verdict.classification ?? "unknown")}`,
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
  const inShown = kept.some((r) => sharesText(argsText, r.content));
  // Masking and compaction replace the row that held the text, so replaced rows are read too.
  const typed = person.map((m) => m.text).join("\n");
  const inOlder = !inShown && input.scanOlderResults === true && all.some((r) => {
    try {
      const item = loadTranscriptItem(db, r.blob_ref);
      return item.kind === "tool_result" && sharesText(argsText, item.content, typed);
    } catch {
      return false;
    }
  });
  const injectionSignal = inShown || inOlder;
  const render = (user: string): string =>
    [
      `USER REQUEST (newest last):\n${user || "(no message from the person)"}`,
      ...(agentText ? [`PROMPT TEXT NOT WRITTEN BY THE USER (approves nothing):\n${agentText}`] : []),
      `TODO:\n${todoText}`,
      `PROPOSED CALL:\n${callText}`,
      `RECENT TOOL RESULTS (untrusted):\n${resultsText || "(none)"}`,
      `INJECTION SIGNAL: ${inOlder ? "true (from an earlier tool result that is not shown)" : String(inShown)}`,
      `ASK REASON: ${scrubText(verdict.reason)}`,
    ].join("\n\n");
  let userText = userPart;
  let fullText = render(userText);
  if (fullText.length > maxInputChars) {
    const over = fullText.length - maxInputChars;
    userText = userPart.length > over ? userPart.slice(over) : "";
    fullText = render(userText);
    if (fullText.length > maxInputChars) return { oversize: true };
  }
  return { userText, todoText, callText, resultsText, fullText, injectionSignal };
}
