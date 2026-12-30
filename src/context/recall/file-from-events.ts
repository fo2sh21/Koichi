import { relative, resolve } from "node:path";
import { sha256Hex } from "../../core/state-dir.ts";
import { hookChangedProblemReason, parseHookChangedEvent } from "../../core/store/hook-changes.ts";
import type { FoldEvent } from "../fold/index-build.ts";

export interface FileEventBase {
  seq: number;
  content: string | null;
}

export type FileFromEvents =
  | { exact: true; content: string | null; from: number }
  | { exact: false; content?: string | null; from?: number; reason: string; seqs: number[] };

interface Pair {
  seq: number;
  tool: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

function parse(payload: string): Record<string, unknown> {
  try {
    const v = JSON.parse(payload) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const PATH_TOOLS = new Set(["read_file", "write_file", "edit_file", "delete_path", "move_path"]);
const NO_FILE_EFFECT = new Set([
  "list_dir",
  "search_corpus",
  "outline",
  "read_symbol",
  "find_symbol",
  "repo_map",
  "dependents",
  "todo",
  "ask_user",
  "current_time",
  "request_tool",
  "request_toolset",
  "note_decision",
  "web_fetch",
  "run_script",
  "history_find",
  "history_expand",
  "context_list",
  "context_expand",
  "context_fold",
  "context_file",
]);

const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);

function eventRel(rootReal: string, cand: unknown): string | null {
  if (typeof cand !== "string" || cand.length === 0) return null;
  return fold(relative(rootReal, resolve(rootReal, cand)).replaceAll("\\", "/"));
}

function fullRead(args: Record<string, unknown>, out: Record<string, unknown>): string | null {
  const content = out["content"];
  if (typeof content !== "string" || out["truncated"] === true || out["outline"] === true || out["unchanged"] === true) return null;
  if (!Object.keys(args).every((k) => k === "path")) return null;
  return out["size_at_check"] === Buffer.byteLength(content, "utf8") ? content : null;
}

function applyEdit(before: string, oldS: string, newS: string, replaceAll: boolean): string | null {
  if (replaceAll) {
    if (!before.includes(oldS)) return null;
    return before.split(oldS).join(newS);
  }
  const parts = before.split(oldS);
  if (parts.length !== 2) return null;
  return `${parts[0]}${newS}${parts[1]}`;
}

export function fileFromEvents(
  events: readonly FoldEvent[],
  rootReal: string,
  rel: string,
  at: number,
  base?: FileEventBase,
  opts?: { stateDir?: string },
): FileFromEvents {
  const baseSeq = base?.seq ?? 0;
  const proposals = new Map<number, { tool: string; args: Record<string, unknown> }>();
  for (const e of events) {
    if (e.kind !== "tool.proposed") continue;
    const p = parse(e.payload);
    const args = p["args"];
    proposals.set(e.id, {
      tool: typeof p["tool"] === "string" ? (p["tool"] as string) : "?",
      args: typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {},
    });
  }
  const pairs: Pair[] = [];
  for (const e of events) {
    if (e.seq <= baseSeq || e.seq > at) continue;
    if (e.kind === "rollback.completed") {
      pairs.push({ seq: e.seq, tool: "rollback.completed", args: {}, result: {} });
      continue;
    }
    if (e.kind === "hook.changed") {
      const actor = (e as { actor?: string }).actor;
      if (actor !== undefined && actor !== "kernel") continue;
      const parsed = parseHookChangedEvent(
        { id: e.id, seq: e.seq, actor, kind: e.kind, payload: e.payload },
        opts,
      );
      const raw = parse(e.payload);
      const rawFiles = raw["files"];
      const declared = raw["fileCount"];
      const emptyOk =
        Array.isArray(rawFiles) &&
        rawFiles.length === 0 &&
        (declared === undefined || declared === 0);
      const truncated = !parsed || parsed.truncated || parsed.incomplete === true || (parsed.files.length === 0 && !emptyOk);
      const why = parsed && (parsed.truncated || parsed.incomplete === true) ? hookChangedProblemReason(parsed) : undefined;
      pairs.push({
        seq: e.seq,
        tool: "hook.changed",
        args: {},
        result: { files: parsed?.files ?? [], truncated, ...(why ? { why } : {}) },
      });
      continue;
    }
    if (e.kind !== "tool.result") continue;
    const p = parse(e.payload);
    const prop = typeof p["proposalId"] === "number" ? proposals.get(p["proposalId"] as number) : undefined;
    const tool = prop?.tool ?? (typeof p["tool"] === "string" ? (p["tool"] as string) : "?");
    if (p["error"] !== undefined && PATH_TOOLS.has(tool)) continue;
    const output = p["output"];
    pairs.push({
      seq: e.seq,
      tool,
      args: prop?.args ?? {},
      result: typeof output === "object" && output !== null ? (output as Record<string, unknown>) : {},
    });
  }
  pairs.sort((a, b) => a.seq - b.seq);

  let known: { content: string | null; from: number } | null =
    base === undefined ? null : { content: base.content, from: base.seq };
  const problems: { seq: number; why: string }[] = [];
  const taints: number[] = [];

  const relKey = fold(rel);
  const matchOf = (cands: readonly unknown[]): "file" | "parent" | null => {
    let parent = false;
    for (const c of cands) {
      const r = eventRel(rootReal, c);
      if (r === null) continue;
      if (r === relKey) return "file";
      if (r.length > 0 && relKey.startsWith(`${r}/`)) parent = true;
    }
    return parent ? "parent" : null;
  };

  for (const pair of pairs) {
    const { seq, tool, args, result } = pair;
    if (tool === "rollback.completed") {
      problems.push({ seq, why: `rollback at #${seq} is not replayed` });
      known = null;
      continue;
    }
    if (tool === "hook.changed") {
      if (result["truncated"] === true) {
        const why = typeof result["why"] === "string" ? result["why"] : "had an incomplete file list";
        problems.push({ seq, why: `hook.changed at #${seq} ${why}` });
        known = null;
        continue;
      }
      const files = Array.isArray(result["files"]) ? (result["files"] as Array<{ path?: unknown }>) : [];
      if (matchOf(files.map((f) => f.path)) !== null) {
        problems.push({ seq, why: `hook.changed at #${seq} modified this file` });
        known = null;
      }
      continue;
    }
    if (NO_FILE_EFFECT.has(tool)) continue;
    if (!PATH_TOOLS.has(tool)) {
      taints.push(seq);
      continue;
    }
    if (tool === "read_file") {
      const content = fullRead(args, result);
      if (content === null) continue;
      if (matchOf([result["path"], result["abs"], args["path"]]) !== "file") continue;
      known = { content, from: seq };
      problems.length = 0;
      continue;
    }
    if (tool === "write_file") {
      const m = matchOf([result["path"], result["abs"], args["path"]]);
      if (m === null) continue;
      const text = args["content"];
      const post = result["postSha256"];
      if (
        m === "file" &&
        typeof text === "string" &&
        text !== "[deferred-over-64k]" &&
        typeof post === "string" &&
        sha256Hex(text) === post
      ) {
        known = { content: text, from: seq };
        problems.length = 0;
      } else {
        problems.push({
          seq,
          why: text === "[deferred-over-64k]" ? `write at #${seq} not recorded in full` : `write at #${seq} could not be verified`,
        });
        known = null;
      }
      continue;
    }
    if (tool === "edit_file") {
      const m = matchOf([result["path"], result["abs"], args["path"]]);
      if (m === null) continue;
      const post = result["postSha256"];
      const oldS = args["old_string"];
      const newS = args["new_string"];
      let after: string | null = null;
      if (
        m === "file" &&
        known !== null &&
        typeof known.content === "string" &&
        typeof oldS === "string" &&
        oldS.length > 0 &&
        typeof newS === "string" &&
        typeof post === "string"
      ) {
        after = applyEdit(known.content, oldS, newS, args["replace_all"] === true);
        if (after !== null && sha256Hex(after) !== post) after = null;
      }
      if (after === null) {
        problems.push({ seq, why: `edit at #${seq} could not be verified` });
        known = null;
      } else {
        known = { content: after, from: seq };
        problems.length = 0;
      }
      continue;
    }
    if (tool === "delete_path") {
      const m = matchOf([result["path"], result["abs"], args["path"]]);
      if (m === null) continue;
      if (m === "file") {
        known = { content: null, from: seq };
        problems.length = 0;
      } else {
        problems.push({ seq, why: `delete at #${seq} could not be verified` });
        known = null;
      }
      continue;
    }
    if (tool === "move_path") {
      const fromM = matchOf([args["from"], result["from"], result["fromAbs"]]);
      const toM = matchOf([args["to"], result["to"], result["abs"]]);
      if (fromM === null && toM === null) continue;
      if (toM === null && fromM === "file") {
        known = { content: null, from: seq };
        problems.length = 0;
      } else {
        problems.push({ seq, why: `move at #${seq} could not be replayed` });
        known = null;
      }
      continue;
    }
  }

  const freshTaints = known === null ? [] : taints.filter((s) => s > known.from);
  if (known !== null && problems.length === 0 && freshTaints.length === 0) {
    return { exact: true, content: known.content, from: known.from };
  }
  const seqs = [...problems.map((p) => p.seq), ...freshTaints].sort((a, b) => a - b);
  const bits = problems.map((p) => p.why);
  for (const s of freshTaints) bits.push(`${pairs.find((x) => x.seq === s)?.tool ?? "a tool"} at #${s} may have changed the file`);
  const out: Extract<FileFromEvents, { exact: false }> = {
    exact: false,
    reason: bits.length > 0 ? bits.join("; ") : "no tool event covers the file",
    seqs,
  };
  if (known !== null) {
    out.content = known.content;
    out.from = known.from;
  }
  return out;
}
