import { lstatSync, statSync } from "node:fs";
import { join } from "node:path";
import { collectToolCallIds, scrubTranscriptItem, type TranscriptEntry, type TranscriptItem } from "../core/transcript.ts";
import { withPathMemo } from "../tools/path-memo.ts";
import { readProjectFile } from "../tools/read_file.ts";

export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

export type InstructionFileStatus = "ok" | "truncated" | "missing" | "unreadable";

export interface InstructionFile {
  path: string;
  content: string;
  truncated: boolean;
  status?: InstructionFileStatus;
}

export function absentInstructionFileStatus(projectRoot: string, path: string): "missing" | "unreadable" {
  try {
    lstatSync(join(projectRoot, path));
    return "unreadable";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return "unreadable";
    try {
      return statSync(projectRoot).isDirectory() ? "missing" : "unreadable";
    } catch {
      return "unreadable";
    }
  }
}

export function readInstructionFiles(
  projectRoot: string,
  opts?: { stateDir?: string; harnessRoot?: string },
): InstructionFile[] {
  return withPathMemo(() => {
    const out: InstructionFile[] = [];
    for (const path of INSTRUCTION_FILES) {
      const r = readProjectFile(projectRoot, path, opts);
      if (r.ok) out.push({ path, content: r.content, truncated: r.truncated, status: r.truncated ? "truncated" : "ok" });
    }
    return out;
  });
}

function scrubbedResultContent(path: string, truncated: boolean, content: string): string {
  const raw = JSON.stringify({ path, truncated, content });
  const scrubbed = scrubTranscriptItem({ kind: "tool_result", toolCallId: "scrub", ok: true, content: raw });
  if (scrubbed.item.kind === "tool_result") return scrubbed.item.content;
  return raw;
}

function newestDeliveredContent(transcript: readonly TranscriptItem[]): Map<string, string> {
  const newest = new Map<string, string>();
  let i = 0;
  while (i < transcript.length) {
    const item = transcript[i]!;
    i++;
    if (item.kind !== "assistant" || item.toolCalls.length === 0) continue;
    if (item.reasoning.length > 0) continue;
    if (!item.toolCalls.every((c) => typeof c.id === "string" && /^hfile\d+_\d+$/.test(c.id) && !c.idGenerated && c.name === "read_file")) {
      continue;
    }
    const results = new Map<string, TranscriptItem & { kind: "tool_result" }>();
    while (i < transcript.length && transcript[i]!.kind === "tool_result") {
      const r = transcript[i]! as TranscriptItem & { kind: "tool_result" };
      if (!results.has(r.toolCallId)) results.set(r.toolCallId, r);
      i++;
    }
    for (const call of item.toolCalls) {
      const args = call.args as { path?: unknown } | null | undefined;
      const path = typeof args === "object" && args !== null ? (args as { path?: unknown }).path : undefined;
      if (typeof path !== "string") continue;
      const result = results.get(call.id);
      if (!result || !result.ok) continue;
      try {
        const parsed = JSON.parse(result.content) as { path?: unknown; truncated?: unknown; content?: unknown } | null;
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.path === path &&
          typeof parsed.truncated === "boolean" &&
          typeof parsed.content === "string"
        ) {
          newest.set(path, result.content);
        }
      } catch {
        continue;
      }
    }
  }
  return newest;
}

export function instructionFileEntries(
  transcript: readonly TranscriptItem[],
  files: readonly InstructionFile[],
  assistantText?: (duePaths: readonly string[]) => string | undefined,
): TranscriptEntry[] {
  if (files.length === 0) return [];
  const scrubbedByPath = new Map<string, string>();
  for (const f of files) scrubbedByPath.set(f.path, scrubbedResultContent(f.path, f.truncated, f.content));
  const newest = newestDeliveredContent(transcript);
  const due = files.filter((f) => newest.get(f.path) !== scrubbedByPath.get(f.path));
  if (due.length === 0) return [];
  const usedIds = collectToolCallIds(transcript);
  let n = transcript.filter((i) => i.kind === "assistant").length;
  while (due.some((_, i) => usedIds.has(`hfile${n}_${i}`))) n++;
  const toolCalls = due.map((f, i) => ({
    id: `hfile${n}_${i}`,
    idGenerated: false,
    name: "read_file",
    args: { path: f.path },
  }));
  const entries: TranscriptEntry[] = [
    { source: "harness", item: { kind: "assistant", text: assistantText?.(due.map((f) => f.path)) ?? "", reasoning: [], toolCalls } },
  ];
  due.forEach((f, i) => {
    entries.push({
      source: "project_file",
      item: { kind: "tool_result", toolCallId: toolCalls[i]!.id, ok: true, content: scrubbedByPath.get(f.path)! },
    });
  });
  return entries;
}
