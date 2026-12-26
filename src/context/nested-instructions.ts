import { isAbsolute, relative } from "node:path";
import type { TranscriptItem } from "../core/transcript.ts";
import { checkReadPath, readProjectFile } from "../tools/read_file.ts";
import { containedIn, resolveInAllowedRoots, rootRealOf } from "../tools/paths.ts";
import { withPathMemo } from "../tools/path-memo.ts";
import type { InstructionFile } from "./instruction-files.ts";

export const NESTED_INSTRUCTION_LIMIT = 8;

export const NESTED_INSTRUCTION_RULE = "When project instruction files apply, the closest file to the file being worked on wins.";

export interface NestedInstructionFiles {
  files: InstructionFile[];
  skipped: number;
}

const FILE_TOOLS = new Set(["read_file", "write_file", "edit_file", "hashline_edit", "move_path", "delete_path"]);

function pathArgs(tool: string, args: unknown): string[] {
  if (typeof args !== "object" || args === null) return [];
  const a = args as Record<string, unknown>;
  if (tool === "move_path") {
    return [a.to, a.from].filter((p): p is string => typeof p === "string" && p.length > 0);
  }
  return typeof a.path === "string" && a.path.length > 0 ? [a.path] : [];
}

function insideDir(dir: string | undefined, abs: string): boolean {
  if (!dir) return false;
  const real = rootRealOf(dir);
  return real !== null && containedIn(real, abs);
}

function touchedFiles(transcript: readonly TranscriptItem[], projectRoot: string, opts: { stateDir?: string; harnessRoot?: string }): string[] {
  const okById = new Map<string, boolean>();
  for (const item of transcript) {
    if (item.kind === "tool_result" && !okById.has(item.toolCallId)) okById.set(item.toolCallId, item.ok);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = transcript.length - 1; i >= 0; i--) {
    const item = transcript[i]!;
    if (item.kind !== "assistant") continue;
    for (let j = item.toolCalls.length - 1; j >= 0; j--) {
      const call = item.toolCalls[j]!;
      if (!FILE_TOOLS.has(call.name)) continue;
      if (/^hfile\d+_\d+$/.test(call.id)) continue;
      if (okById.get(call.id) !== true) continue;
      for (const path of pathArgs(call.name, call.args)) {
        const r = checkReadPath({ path }, projectRoot, { ...opts, suggest: false });
        let abs: string | undefined;
        let root: string | undefined;
        if (!("reason" in r)) {
          if (!r.inProjectRoot) continue;
          abs = r.abs;
          root = r.matchedRootReal;
        } else if (r.reason.startsWith("path not found:")) {
          const m = resolveInAllowedRoots(projectRoot, [], path);
          if (m.status !== "missing" || !m.inProjectRoot) continue;
          abs = m.candidateAbs;
          root = m.matchedRootReal;
        } else {
          continue;
        }
        if (insideDir(opts.stateDir, abs) || insideDir(opts.harnessRoot, abs)) continue;
        const rel = relative(root, abs).replace(/\\/g, "/");
        if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
        if (!seen.has(rel)) {
          seen.add(rel);
          out.push(rel);
        }
      }
    }
  }
  return out;
}

function readFolderInstruction(
  projectRoot: string,
  folder: string,
  opts: { stateDir?: string; harnessRoot?: string },
): InstructionFile | null {
  const agentsPath = `${folder}/AGENTS.md`;
  const agents = readProjectFile(projectRoot, agentsPath, opts);
  if (agents.ok) {
    return { path: agentsPath, content: agents.content, truncated: agents.truncated, status: agents.truncated ? "truncated" : "ok" };
  }
  if (!agents.reason.startsWith("path not found:")) return null;
  const claudePath = `${folder}/CLAUDE.md`;
  const claude = readProjectFile(projectRoot, claudePath, opts);
  if (!claude.ok) return null;
  return { path: claudePath, content: claude.content, truncated: claude.truncated, status: claude.truncated ? "truncated" : "ok" };
}

export function nestedInstructionFiles(
  transcript: readonly TranscriptItem[],
  projectRoot: string,
  opts: { stateDir?: string; harnessRoot?: string } = {},
): NestedInstructionFiles {
  return withPathMemo(() => {
    const touched = touchedFiles(transcript, projectRoot, opts);
    const seenFolders = new Set<string>();
    const ordered: { folder: string; depth: number; priority: number; file: InstructionFile }[] = [];
    let priority = 0;
    for (const rel of touched) {
      const segments = rel.split("/");
      const depth = segments.length - 1;
      for (let i = depth; i >= 1; i--) {
        const folder = segments.slice(0, i).join("/");
        if (folder.split("/").some((s) => s.toLowerCase() === ".git" || s.toLowerCase() === "node_modules")) continue;
        if (seenFolders.has(folder)) continue;
        seenFolders.add(folder);
        const file = readFolderInstruction(projectRoot, folder, opts);
        if (file) ordered.push({ folder, depth: i, priority: priority++, file });
      }
    }
    const selected = ordered.slice(0, NESTED_INSTRUCTION_LIMIT);
    const skipped = ordered.length - selected.length;
    selected.sort((a, b) => a.depth - b.depth || a.priority - b.priority || a.folder.localeCompare(b.folder));
    return { files: selected.map((s) => s.file), skipped };
  });
}

export function nestedInstructionNotice(skipped: number): string {
  if (skipped <= 0) return NESTED_INSTRUCTION_RULE;
  const more = skipped === 1 ? "1 more was" : `${skipped} more were`;
  return `${NESTED_INSTRUCTION_RULE} Only the ${NESTED_INSTRUCTION_LIMIT} nested instruction files nearest to the most recently touched files are shown; ${more} skipped.`;
}

export function nestedInstructionText(skipped: number): (duePaths: readonly string[]) => string | undefined {
  return (duePaths) => (duePaths.some((p) => p.includes("/")) ? nestedInstructionNotice(skipped) : undefined);
}
