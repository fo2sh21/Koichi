import { readdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalJson } from "../../core/jcs.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import { isSecretPath } from "../../tools/path-policy.ts";
import { resolveInAllowedRoots, statRegular } from "../../tools/paths.ts";
import { commandEvidence } from "./evidence-command.ts";
import { mcpEvidence, type McpReviewInfo } from "./evidence-mcp.ts";
import { scrubText } from "./input.ts";

export interface EvidenceSection {
  title: string;
  text: string;
}

/** What a call will touch, looked up by the kernel rather than claimed by the agent. */
export interface ReviewEvidence {
  /** Stands in for the raw args when the sections already show their long parts. */
  args?: unknown;
  sections: EvidenceSection[];
  /** Things that matter and could not be shown. */
  gaps: string[];
  sendsOut: boolean;
  /** It publishes something: a push, a release, a message to a service. */
  publishes?: boolean;
  /** True when the reviewed call is an external MCP server tool. */
  mcp?: true;
  digest: string;
}

export type EvidenceDraft = Omit<ReviewEvidence, "digest">;

export interface EvidenceScope {
  projectRoot: string;
  allowedRoots: readonly string[];
  stateDir?: string;
}

const MAX_FILE_BYTES = 256 * 1024;

export type FileText = { text: string } | { absent: true } | { hidden: string };

const isNetworkPath = (path: string): boolean => /^[\\/]{2}/.test(path);

/** Reads a file only where the agent itself could, so a review never leaks more than a read would. */
export function readForReview(path: string, scope: EvidenceScope): FileText {
  if (isNetworkPath(path)) return { hidden: "it is on a network share" };
  const found = resolveInAllowedRoots(scope.projectRoot, scope.allowedRoots, path);
  if (found.status === "missing") return { absent: true };
  if (found.status !== "ok") return { hidden: "it is outside the folders the agent may read" };
  if (isSecretPath(found.abs, scope.stateDir)) return { hidden: "it is a secrets file" };
  const stat = statRegular(found.abs);
  if (stat === null) return { hidden: "it is not a plain file" };
  if (stat.size > MAX_FILE_BYTES) return { hidden: `it is ${stat.size} bytes, too large to show` };
  const text = readFileSync(found.abs, "utf8");
  return text.includes("\0") ? { hidden: "it is a binary file" } : { text: scrubText(text) };
}

export function describePath(path: string): string {
  if (isNetworkPath(path)) return "on a network share, not looked up";
  try {
    const stat = statSync(path);
    return stat.isDirectory() ? `existing folder, ${readdirSync(path).length} entries` : `existing file, ${stat.size} bytes`;
  } catch {
    return "does not exist yet";
  }
}

const mark = (sign: string, lines: readonly string[]): string[] => lines.map((line) => `${sign} ${line}`);

export function lineDiff(before: string, after: string): string {
  const old = before.split(/\r?\n/);
  const now = after.split(/\r?\n/);
  let head = 0;
  while (head < old.length && head < now.length && old[head] === now[head]) head++;
  let tail = 0;
  while (tail < old.length - head && tail < now.length - head && old[old.length - 1 - tail] === now[now.length - 1 - tail]) tail++;
  return [`(${head} equal lines before)`, ...mark("-", old.slice(head, old.length - tail)), ...mark("+", now.slice(head, now.length - tail)), `(${tail} equal lines after)`].join("\n");
}

const undoNote = (old: FileText): string =>
  "absent" in old
    ? "Undo: the file is new, so it can simply be removed."
    : "text" in old && !old.text.includes("[REDACTED")
      ? "Undo: the old content is backed up first."
      : "Undo: the old content may not be backed up.";

function writeEvidence(rec: Record<string, unknown>, path: string, scope: EvidenceScope): EvidenceDraft {
  const content = scrubText(String(rec.content ?? ""));
  const old = readForReview(path, scope);
  const { content: _, ...rest } = rec;
  const change =
    "text" in old
      ? { title: "Change to the file (- old, + new)", text: lineDiff(old.text, content) }
      : { title: "Whole new content", text: content };
  return {
    args: { ...rest, contentChars: content.length },
    sections: [{ title: "Target", text: `${path}: ${describePath(path)}\n${undoNote(old)}` }, change],
    gaps: "hidden" in old ? [`the old content of ${path}: ${old.hidden}`] : [],
    sendsOut: false,
  };
}

function editEvidence(rec: Record<string, unknown>, path: string, scope: EvidenceScope): EvidenceDraft {
  const { old_string: before, new_string: after, ...rest } = rec;
  return {
    args: rest,
    sections: [
      { title: "Target", text: `${path}: ${describePath(path)}\n${undoNote(readForReview(path, scope))}` },
      { title: "Change to the file (- old, + new)", text: scrubText([...mark("-", String(before ?? "").split("\n")), ...mark("+", String(after ?? "").split("\n"))].join("\n")) },
    ],
    gaps: [],
    sendsOut: false,
  };
}

function pathsEvidence(paths: readonly string[]): EvidenceDraft {
  const text = [...paths.map((p) => `${p}: ${describePath(p)}`), "Undo: files that do not hold secrets are backed up first."].join("\n");
  return { sections: [{ title: "Target", text }], gaps: [], sendsOut: false };
}

function draftFor(tool: string, rec: Record<string, unknown>, abs: string | undefined, scope: EvidenceScope): EvidenceDraft {
  if (tool === "run_cmd") return commandEvidence(rec, scope);
  if (abs !== undefined) {
    if (tool === "write_file") return writeEvidence(rec, abs, scope);
    if (tool === "edit_file") return editEvidence(rec, abs, scope);
    if (tool === "delete_path") return pathsEvidence([abs]);
    if (tool === "move_path") return pathsEvidence([rec.from, rec.to].map((p) => resolve(scope.projectRoot, String(p))));
  }
  return { sections: [], gaps: [], sendsOut: false };
}

export function gatherEvidence(input: {
  tool: string;
  args: unknown;
  abs: string | undefined;
  scope: EvidenceScope;
  mcp?: McpReviewInfo;
}): ReviewEvidence {
  const rec = (typeof input.args === "object" && input.args !== null ? input.args : {}) as Record<string, unknown>;
  let draft: EvidenceDraft;
  try {
    draft = input.mcp ? mcpEvidence(input.mcp, input.args) : draftFor(input.tool, rec, input.abs, input.scope);
  } catch {
    draft = { sections: [], gaps: ["what this call touches: the lookup failed"], sendsOut: true };
  }
  return { ...draft, digest: sha256Hex(canonicalJson([draft.sections, draft.gaps])) };
}

const STANDS_OUT = /curl|wget|https?:|fetch\(|socket|\brm\b|rmSync|rmtree|unlink|\beval\b|\bexec|spawn|subprocess|child_process|os\.system|base64|token|secret|passw|credential|\.ssh|\.env\b|process\.env|git push|sudo|chmod/i;
const MAX_STANDOUTS = 10;

function clip(text: string, room: number): string {
  const head = text.slice(0, Math.floor(room * 0.5));
  const tail = text.slice(text.length - Math.floor(room * 0.2));
  const middle = text.slice(head.length, text.length - tail.length);
  const all = middle.split("\n").filter((line) => STANDS_OUT.test(line));
  let left = Math.floor(room * 0.25);
  const shown: string[] = [];
  for (const line of all.slice(0, MAX_STANDOUTS)) {
    const short = line.trim().slice(0, 200);
    if (short.length + 1 > left) break;
    left -= short.length + 1;
    shown.push(short);
  }
  const notes = all.length > 0 ? `; ${all.length} lines in it stand out, ${shown.length} shown here:\n${shown.join("\n")}` : "";
  return `${head}\n[... ${middle.length} characters not shown${notes}\n...]\n${tail}`;
}

const CLIP_OVERHEAD = 120;

/** Fits the sections into `room` characters and says what had to be left out. */
export function renderEvidence(evidence: ReviewEvidence, room: number): { text: string; gaps: string[] } {
  const gaps = [...evidence.gaps];
  const parts: string[] = [];
  let left = room;
  evidence.sections.forEach((section, i) => {
    const share = Math.floor(left / (evidence.sections.length - i)) - section.title.length - 3;
    let text = section.text;
    if (text.length > share) {
      gaps.push(`part of "${section.title}"`);
      text = share > CLIP_OVERHEAD * 2 ? clip(text, share - CLIP_OVERHEAD) : "(no room to show it)";
    }
    parts.push(`${section.title}:\n${text}`);
    left -= section.title.length + text.length + 3;
  });
  return { text: parts.join("\n\n"), gaps };
}
