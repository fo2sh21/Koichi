import type { TranscriptItem } from "../core/transcript.ts";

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
  "Copy file paths, error messages and commands exactly. Under Failed attempts, list what was tried and did not work, and why. Do not call any tool.",
].join("\n");

export function summaryInstruction(previous?: string): string {
  if (previous === undefined) return BASE_INSTRUCTION;
  return `${BASE_INSTRUCTION}\n\nAn earlier summary already covers the start of the run. Merge the new work into it and keep everything in it that is still true:\n${previous}`;
}

export function summaryRequestItems(items: readonly TranscriptItem[], previous?: string): TranscriptItem[] {
  return [...items, { kind: "note", text: summaryInstruction(previous) }];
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

export function summaryItemText(text: string, seqFrom: number, seqTo: number): string {
  return `${text}\n\n(This summary replaces events ${seqFrom}–${seqTo} of the run log.)`;
}
