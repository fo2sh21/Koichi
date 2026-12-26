import { isAbsolute, relative } from "node:path";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { loadTranscriptItem, type TranscriptItem } from "../core/transcript.ts";
import { chainHops } from "./fold/hops.ts";
import { checkReadPath, readProjectFile } from "../tools/read_file.ts";
import { containedIn, resolveInAllowedRoots, rootRealOf } from "../tools/paths.ts";
import { withPathMemo } from "../tools/path-memo.ts";
import { escapeUntrustedMarkers } from "./markers.ts";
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

function touchedRelPath(projectRoot: string, path: string, opts: { stateDir?: string; harnessRoot?: string }): string | null {
  const r = checkReadPath({ path }, projectRoot, { ...opts, suggest: false });
  let abs: string | undefined;
  let root: string | undefined;
  if (!("reason" in r)) {
    if (!r.inProjectRoot) return null;
    abs = r.abs;
    root = r.matchedRootReal;
  } else if (r.reason.startsWith("path not found:")) {
    const m = resolveInAllowedRoots(projectRoot, [], path);
    if (m.status !== "missing" || !m.inProjectRoot) return null;
    abs = m.candidateAbs;
    root = m.matchedRootReal;
  } else {
    return null;
  }
  if (insideDir(opts.stateDir, abs) || insideDir(opts.harnessRoot, abs)) return null;
  const rel = relative(root, abs).replace(/\\/g, "/");
  if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
  return rel;
}

function isFileCall(id: string, name: string): boolean {
  return FILE_TOOLS.has(name) && !/^hfile\d+_\d+$/.test(id);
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
      if (!isFileCall(call.id, call.name)) continue;
      if (okById.get(call.id) !== true) continue;
      for (const path of pathArgs(call.name, call.args)) {
        const rel = touchedRelPath(projectRoot, path, opts);
        if (rel !== null && !seen.has(rel)) {
          seen.add(rel);
          out.push(rel);
        }
      }
    }
  }
  return out;
}

interface TouchedRow {
  item_kind: string;
  blob_ref: string;
}

const HISTORY_ROWS = 400;
const HISTORY_PATHS = 20;
const droppedByDb = new WeakMap<Database, { key: string; paths: string[] }>();

function droppedPaths(db: Database, runId: string): string[] {
  const dropped = db.query("SELECT COUNT(*) AS n, MAX(superseded_by) AS last FROM proj_transcript WHERE run_id = ? AND superseded_by IS NOT NULL").get(runId) as {
    n: number;
    last: number | null;
  };
  const key = `${runId}:${dropped.n}:${dropped.last ?? ""}`;
  const cached = droppedByDb.get(db);
  if (cached?.key === key) return cached.paths;
  const rows: TouchedRow[] = [];
  for (const hop of chainHops(db, runId).reverse()) {
    if (rows.length >= HISTORY_ROWS) break;
    const live = hop.runId === runId ? "AND superseded_by IS NOT NULL" : "";
    rows.push(
      ...(db
        .query(
          `SELECT item_kind, blob_ref FROM proj_transcript WHERE run_id = ? AND seq < ? ${live} AND item_kind IN ('assistant', 'tool_result') ORDER BY seq DESC, idx DESC LIMIT ?`,
        )
        .all(hop.runId, hop.until, HISTORY_ROWS - rows.length) as TouchedRow[]),
    );
  }
  const ok = new Set<string>();
  const paths = new Set<string>();
  for (const row of rows) {
    if (paths.size >= HISTORY_PATHS) break;
    let item: TranscriptItem;
    try {
      item = loadTranscriptItem(db, row.blob_ref);
    } catch {
      continue;
    }
    if (item.kind === "tool_result" && item.ok) ok.add(item.toolCallId);
    if (item.kind !== "assistant") continue;
    for (const call of [...item.toolCalls].reverse()) {
      if (!isFileCall(call.id, call.name) || !ok.has(call.id)) continue;
      for (const path of pathArgs(call.name, call.args)) if (paths.size < HISTORY_PATHS) paths.add(path);
    }
  }
  const out = [...paths];
  droppedByDb.set(db, { key, paths: out });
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
    return {
      path: agentsPath,
      content: escapeUntrustedMarkers(agents.content),
      truncated: agents.truncated,
      status: agents.truncated ? "truncated" : "ok",
    };
  }
  if (!agents.reason.startsWith("path not found:")) return null;
  const claudePath = `${folder}/CLAUDE.md`;
  const claude = readProjectFile(projectRoot, claudePath, opts);
  if (!claude.ok) return null;
  return {
    path: claudePath,
    content: escapeUntrustedMarkers(claude.content),
    truncated: claude.truncated,
    status: claude.truncated ? "truncated" : "ok",
  };
}

export function nestedInstructionFiles(
  transcript: readonly TranscriptItem[],
  projectRoot: string,
  opts: { stateDir?: string; harnessRoot?: string; db?: Database; runId?: string } = {},
): NestedInstructionFiles {
  return withPathMemo(() => {
    const touched = touchedFiles(transcript, projectRoot, opts);
    if (opts.db && opts.runId) {
      const known = new Set(touched);
      for (const path of droppedPaths(opts.db, opts.runId)) {
        const rel = touchedRelPath(projectRoot, path, opts);
        if (rel === null || known.has(rel)) continue;
        known.add(rel);
        touched.push(rel);
      }
    }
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
