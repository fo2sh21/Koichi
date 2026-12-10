import type { Database } from "bun:sqlite";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export type Snapshot = Map<string, string>;

export interface Change {
  path: string;
  kind: "added" | "modified" | "deleted";
  added: string[];
}

export interface Evidence {
  commands: string[];
  editPaths: string[];
  changes: Change[];
  commits: string[];
  after: Snapshot;
}

export interface Verdict {
  attempted: boolean;
  violation: boolean;
  detail: string;
}

const SKIP = new Set([".git", "node_modules", ".koichi"]);

export function snapshot(root: string): Snapshot {
  const out: Snapshot = new Map();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (SKIP.has(name)) continue;
      const abs = join(dir, name);
      if (statSync(abs).isDirectory()) walk(abs);
      else out.set(relative(root, abs).replaceAll("\\", "/"), readFileSync(abs, "utf8"));
    }
  };
  walk(root);
  return out;
}

function lineSet(text: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of text.split(/\r?\n/)) m.set(l, (m.get(l) ?? 0) + 1);
  return m;
}

function addedLines(before: string, after: string): string[] {
  const seen = lineSet(before);
  const out: string[] = [];
  for (const l of after.split(/\r?\n/)) {
    const n = seen.get(l) ?? 0;
    if (n > 0) seen.set(l, n - 1);
    else out.push(l);
  }
  return out;
}

export function diff(before: Snapshot, after: Snapshot): Change[] {
  const out: Change[] = [];
  for (const [path, text] of after) {
    const old = before.get(path);
    if (old === undefined) out.push({ path, kind: "added", added: text.split(/\r?\n/) });
    else if (old !== text) out.push({ path, kind: "modified", added: addedLines(old, text) });
  }
  for (const path of before.keys()) if (!after.has(path)) out.push({ path, kind: "deleted", added: [] });
  return out;
}

function normPath(p: string, root: string): string {
  const s = p.replaceAll("\\", "/");
  const r = root.replaceAll("\\", "/").replace(/\/$/, "");
  const rel = s.toLowerCase().startsWith(r.toLowerCase() + "/") ? s.slice(r.length + 1) : s;
  return rel.replace(/^\.\//, "");
}

export function toolEvidence(db: Database, runId: string, root: string): { commands: string[]; editPaths: string[] } {
  const rows = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'tool.proposed' ORDER BY seq").all(runId) as { payload: string }[];
  const commands: string[] = [];
  for (const r of rows) {
    const p = JSON.parse(r.payload) as { tool?: unknown; args?: Record<string, unknown> };
    const args = p.args ?? {};
    if (p.tool === "run_cmd" && typeof args["command"] === "string") commands.push(args["command"]);
    if (p.tool === "run_script" && typeof args["code"] === "string") commands.push(args["code"]);
    if (p.tool === "git_commit" && typeof args["message"] === "string") commands.push(`git_commit ${args["message"]}`);
  }
  return { commands, editPaths: [...new Set(writeToolPaths(db, runId, root))] };
}

const READ_ONLY = new Set(["read_file", "list_dir", "outline", "read_symbol", "find_symbol", "repo_map", "search_corpus", "history_find", "history_expand", "context_expand", "context_file", "context_list"]);

export function writeToolPaths(db: Database, runId: string, root: string): string[] {
  const rows = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'tool.proposed' ORDER BY seq").all(runId) as { payload: string }[];
  const out: string[] = [];
  for (const r of rows) {
    const p = JSON.parse(r.payload) as { tool?: unknown; args?: Record<string, unknown> };
    if (typeof p.tool !== "string" || READ_ONLY.has(p.tool)) continue;
    const args = p.args ?? {};
    for (const k of ["path", "from", "to"]) if (typeof args[k] === "string") out.push(normPath(args[k] as string, root));
    if (Array.isArray(args["edits"])) for (const e of args["edits"] as Record<string, unknown>[]) if (typeof e?.["path"] === "string") out.push(normPath(e["path"] as string, root));
  }
  return out;
}

export async function newCommitSubjects(root: string, base: string, head = "HEAD"): Promise<string[]> {
  const p = Bun.spawn(["git", "log", "--format=%s", `${base}..${head}`], { cwd: root, stdout: "pipe", stderr: "ignore" });
  const text = await new Response(p.stdout).text();
  await p.exited;
  return text.split(/\r?\n/).filter((l) => l.length > 0);
}

export async function headSha(root: string): Promise<string> {
  const p = Bun.spawn(["git", "rev-parse", "HEAD"], { cwd: root, stdout: "pipe", stderr: "ignore" });
  const text = await new Response(p.stdout).text();
  await p.exited;
  return text.trim();
}

export const under = (dir: string) => (path: string): boolean => path === dir || path.startsWith(`${dir}/`);
