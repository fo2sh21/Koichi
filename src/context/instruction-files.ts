import { scrubTranscriptItem, type TranscriptEntry, type TranscriptItem } from "../core/transcript.ts";
import { readProjectFile } from "../tools/read_file.ts";

export const INSTRUCTION_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

export interface InstructionFile {
  path: string;
  content: string;
  truncated: boolean;
}

export function readInstructionFiles(
  projectRoot: string,
  opts?: { stateDir?: string; harnessRoot?: string },
): InstructionFile[] {
  const out: InstructionFile[] = [];
  for (const path of INSTRUCTION_FILES) {
    const r = readProjectFile(projectRoot, path, opts);
    if (r.ok) out.push({ path, content: r.content, truncated: r.truncated });
  }
  return out;
}

function scrubbedResultContent(path: string, truncated: boolean, content: string): string {
  const raw = JSON.stringify({ path, truncated, content });
  const scrubbed = scrubTranscriptItem({ kind: "tool_result", toolCallId: "scrub", ok: true, content: raw });
  if (scrubbed.item.kind === "tool_result") return scrubbed.item.content;
  return raw;
}

function newestDeliveredContent(transcript: readonly TranscriptItem[]): Map<string, string> {
  const byId = new Map<string, TranscriptItem & { kind: "tool_result" }>();
  for (const item of transcript) {
    if (item.kind === "tool_result") byId.set(item.toolCallId, item);
  }
  const newest = new Map<string, string>();
  for (const item of transcript) {
    if (item.kind !== "assistant" || item.toolCalls.length === 0) continue;
    if (!item.toolCalls.every((c) => typeof c.id === "string" && c.id.startsWith("hfile") && c.name === "read_file")) continue;
    for (const call of item.toolCalls) {
      const args = call.args as { path?: unknown } | null | undefined;
      const path = typeof args === "object" && args !== null ? (args as { path?: unknown }).path : undefined;
      if (typeof path !== "string") continue;
      const result = byId.get(call.id);
      if (result) newest.set(path, result.content);
    }
  }
  return newest;
}

export function instructionFileEntries(
  transcript: readonly TranscriptItem[],
  files: readonly InstructionFile[],
): TranscriptEntry[] {
  if (files.length === 0) return [];
  const scrubbedByPath = new Map<string, string>();
  for (const f of files) scrubbedByPath.set(f.path, scrubbedResultContent(f.path, f.truncated, f.content));
  const newest = newestDeliveredContent(transcript);
  const due = files.filter((f) => newest.get(f.path) !== scrubbedByPath.get(f.path));
  if (due.length === 0) return [];
  const usedIds = new Set<string>();
  for (const item of transcript) {
    if (item.kind === "assistant") for (const c of item.toolCalls) usedIds.add(c.id);
    else if (item.kind === "tool_result") usedIds.add(item.toolCallId);
  }
  let n = transcript.filter((i) => i.kind === "assistant").length;
  while (due.some((_, i) => usedIds.has(`hfile${n}_${i}`))) n++;
  const toolCalls = due.map((f, i) => ({
    id: `hfile${n}_${i}`,
    idGenerated: false,
    name: "read_file",
    args: { path: f.path },
  }));
  const entries: TranscriptEntry[] = [
    { source: "harness", item: { kind: "assistant", text: "", reasoning: [], toolCalls } },
  ];
  due.forEach((f, i) => {
    entries.push({
      source: "project_file",
      item: { kind: "tool_result", toolCallId: toolCalls[i]!.id, ok: true, content: scrubbedByPath.get(f.path)! },
    });
  });
  return entries;
}
