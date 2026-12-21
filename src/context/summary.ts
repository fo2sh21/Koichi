import type { TranscriptItem } from "../core/transcript.ts";
import { flattenForSummary } from "./summary-flatten.ts";

export const SUMMARY_SECTIONS = [
  "Goal",
  "Done",
  "Decisions",
  "Files touched",
  "Failed attempts",
  "Open problems",
  "Next",
] as const;

export const SUMMARY_MAX_CHARS = 24_000;

const BASE_INSTRUCTION = [
  "Stop working on the task. Write a summary of the conversation so far that replaces it; you will continue from the summary alone.",
  "Use exactly these sections, each as a level-2 Markdown heading in this order: Goal, Done, Decisions, Files touched, Failed attempts, Open problems, Next.",
  "Copy file paths, error messages, commands and exact values the task needs (codes, ids, names, numbers, settings read from files or outputs) exactly. Under Failed attempts, list what was tried and did not work, and why. Do not call any tool.",
  `Keep the whole summary under ${SUMMARY_MAX_CHARS} characters; if the earlier summary is already close, compress older detail first.`,
].join("\n");

export function summaryInstruction(previous?: string, feedback?: string): string {
  let out = BASE_INSTRUCTION;
  if (previous !== undefined) {
    out += `\n\nAn earlier summary already covers the start of the run. Merge the new work into it and keep everything in it that is still true:\n${previous}`;
  }
  if (feedback !== undefined) {
    out += `\n\nYour previous attempt failed: ${feedback}. Reply again with the complete summary and fix that problem.`;
  }
  return out;
}

export function summaryRequestItems(items: readonly TranscriptItem[], previous?: string, feedback?: string): TranscriptItem[] {
  return [...items, { kind: "note", text: summaryInstruction(previous, feedback) }];
}

export type SummaryValidation = { ok: true; text: string } | { ok: false; reason: string };

export function validateSummary(text: string): SummaryValidation {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false, reason: "empty" };
  if (trimmed.length > SUMMARY_MAX_CHARS) return { ok: false, reason: "too long" };
  const lines = new Set(trimmed.split("\n").map((l) => l.trimEnd().toLowerCase()));
  for (const name of SUMMARY_SECTIONS) {
    if (!lines.has(`## ${name.toLowerCase()}`)) return { ok: false, reason: `missing section: ${name}` };
  }
  return { ok: true, text: trimmed };
}

export const UNRESOLVED_VERIFIER_ERRORS_HEADING = "## Unresolved verifier errors";

export function summaryItemText(text: string, seqFrom: number, seqTo: number): string {
  return `${text}\n\n(This summary replaces events ${seqFrom}–${seqTo} of the run log.)`;
}

export function appendUnresolvedVerifierErrors(text: string, errors: readonly string[]): string {
  if (errors.length === 0) return text;
  const bullets = errors.map((e) => `- ${e.replace(/\r?\n/g, "\n  ")}`).join("\n");
  return `${text}\n\n${UNRESOLVED_VERIFIER_ERRORS_HEADING}\n${bullets}`;
}

export function stripUnresolvedVerifierErrors(text: string): string {
  let out = text;
  while (true) {
    const lines = out.split("\n");
    const start = lines.findIndex((l) => l.trimEnd() === UNRESOLVED_VERIFIER_ERRORS_HEADING);
    if (start < 0) return out;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i]!.startsWith("## ")) {
        end = i;
        break;
      }
    }
    const before = lines.slice(0, start);
    while (before.length > 0 && before[before.length - 1]!.trim() === "") before.pop();
    const after = lines.slice(end);
    while (after.length > 0 && after[0]!.trim() === "") after.shift();
    if (before.length === 0) out = after.join("\n");
    else if (after.length === 0) out = before.join("\n");
    else out = `${before.join("\n")}\n\n${after.join("\n")}`;
  }
}

export interface SummaryReply {
  text: string;
  toolCalls: number;
  error?: string;
  stop?: boolean;
}

export type SummaryStage = "whole" | "retry" | "first_half" | "second_half";

export type SummarySend = (items: readonly TranscriptItem[], stage?: SummaryStage, opts?: { noTools?: boolean; purpose?: string }) => Promise<SummaryReply>;

export interface SummaryAttempt {
  stage: SummaryStage;
  ok: boolean;
  reason?: string;
}

export class SummaryFailed extends Error {
  readonly attempts: SummaryAttempt[];
  constructor(message: string, attempts: SummaryAttempt[]) {
    super(message);
    this.name = "SummaryFailed";
    this.attempts = attempts;
  }
}

export function splitAtTurn(items: readonly TranscriptItem[]): [TranscriptItem[], TranscriptItem[]] | null {
  let best = -1;
  let bestDist = Infinity;
  const middle = items.length / 2;
  for (let i = 0; i < items.length; i++) {
    if (i === 0) continue;
    if (items[i]!.kind !== "assistant") continue;
    const dist = Math.abs(i - middle);
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  }
  if (best < 0) return null;
  const first = items.slice(0, best);
  const second = items.slice(best);
  if (first.length === 0 || second.length === 0) return null;
  return [[...first], [...second]];
}

function classify(reply: SummaryReply): { ok: true; text: string } | { ok: false; reason: string } {
  if (reply.error !== undefined) return { ok: false, reason: reply.error };
  if (reply.toolCalls > 0) return { ok: false, reason: "called a tool" };
  const v = validateSummary(reply.text);
  if (!v.ok) return { ok: false, reason: v.reason };
  return { ok: true, text: v.text };
}

export async function summarize(
  send: SummarySend,
  items: readonly TranscriptItem[],
  previous?: string,
): Promise<{ text: string; attempts: SummaryAttempt[] }> {
  const attempts: SummaryAttempt[] = [];
  let stopped = false;
  let calledTool = false;
  let lastReason: string | undefined;
  const attempt = async (
    stage: SummaryAttempt["stage"],
    part: readonly TranscriptItem[],
    prev?: string,
    feedback?: string,
  ): Promise<string | null> => {
    const req = summaryRequestItems(calledTool ? flattenForSummary(part) : part, prev, feedback);
    const reply = await send(req, stage, calledTool ? { noTools: true } : undefined);
    const res = classify(reply);
    if (reply.toolCalls > 0) calledTool = true;
    attempts.push(res.ok ? { stage, ok: true } : { stage, ok: false, reason: res.reason });
    if (reply.stop) stopped = true;
    lastReason = res.ok ? undefined : res.reason;
    return res.ok ? res.text : null;
  };
  const stage = async (
    name: SummaryAttempt["stage"],
    part: readonly TranscriptItem[],
    prev?: string,
    feedback?: string,
  ): Promise<string | null> => {
    const usedNoTools = calledTool;
    const first = await attempt(name, part, prev, feedback);
    if (first !== null) return first;
    if (usedNoTools || stopped || lastReason !== "called a tool") return null;
    return attempt(name, part, prev, feedback ? `called a tool; do not call any tool (and earlier: ${feedback})` : "called a tool; do not call any tool");
  };
  const fail = (): never => {
    throw new SummaryFailed(`summary failed after ${attempts.length} attempts`, [...attempts]);
  };
  const whole = await stage("whole", items, previous);
  if (whole !== null) return { text: whole, attempts };
  if (stopped) return fail();
  const retry = await stage("retry", items, previous, lastReason);
  if (retry !== null) return { text: retry, attempts };
  if (stopped) return fail();
  const split = splitAtTurn(items);
  if (split === null) return fail();
  const [first, second] = split;
  const firstText = await stage("first_half", first, previous);
  if (firstText === null || stopped) return fail();
  const secondText = await stage("second_half", [first[0]!, ...second], firstText);
  return secondText === null ? fail() : { text: secondText, attempts };
}
