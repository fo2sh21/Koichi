import { sha256Hex } from "../../core/state-dir.ts";
import { cmdFacts } from "./cmd-facts.ts";

export interface FoldEvent {
  id: number;
  seq: number;
  kind: string;
  payload: string;
}

export type FoldEntry =
  | { kind: "read"; seq: number; path: string; lines?: string; sha256: string | null; truncated: boolean }
  | { kind: "edit"; seq: number; path: string; preSha256: string | null; postSha256: string | null }
  | { kind: "cmd"; seq: number; command: string; exitCode: number | null; passed?: number; failed?: number; firstError?: string }
  | { kind: "error"; seq: number; tool: string; first: string }
  | { kind: "verifier"; seq: number; ok: boolean; paths: string[] }
  | { kind: "approval"; seq: number; tool: string; by: "human" | "auto" | "denied"; reason?: string }
  | { kind: "todo"; seq: number; items: { content: string; status: string }[] }
  | { kind: "checkpoint"; seq: number; label: string };

export interface FoldCard {
  seqFrom: number;
  seqTo: number;
  step: string | null;
  checkpointStart: number | null;
  checkpointEnd: number | null;
  entries: FoldEntry[];
}

const WRITE_TOOLS = new Set(["edit_file", "write_file", "hashline_edit", "move_path", "delete_path"]);

function parse(e: FoldEvent): Record<string, unknown> {
  try {
    const v = JSON.parse(e.payload) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const firstLine = (s: string): string => (s.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "").slice(0, 200);

function resultEntries(seq: number, tool: string, args: Record<string, unknown>, p: Record<string, unknown>): FoldEntry[] {
  const out = (p["output"] ?? {}) as Record<string, unknown>;
  const error = str(p["error"]);
  const entries: FoldEntry[] = [];
  if (tool === "read_file" && error === undefined) {
    const content = str(out["content"]);
    const lines = str(out["lines"]);
    entries.push({
      kind: "read",
      seq,
      path: str(out["path"]) ?? str(args["path"]) ?? "?",
      ...(lines !== undefined ? { lines } : {}),
      sha256: content !== undefined ? sha256Hex(content) : null,
      truncated: out["truncated"] === true,
    });
  } else if (WRITE_TOOLS.has(tool) && error === undefined) {
    entries.push({
      kind: "edit",
      seq,
      path: str(out["path"]) ?? str(out["to"]) ?? str(args["path"]) ?? "?",
      preSha256: str(out["preSha256"]) ?? null,
      postSha256: str(out["postSha256"]) ?? null,
    });
  } else if (tool === "run_cmd") {
    const exitCode = typeof out["exitCode"] === "number" ? out["exitCode"] : null;
    const text = str(out["output"]) ?? [str(out["stdout"]), str(out["stderr"])].filter((x) => x !== undefined).join("\n");
    const facts = cmdFacts(text, exitCode !== 0 || error !== undefined);
    entries.push({ kind: "cmd", seq, command: str(args["command"]) ?? str(args["cmd"]) ?? "?", exitCode, ...facts });
  }
  if (error !== undefined) entries.push({ kind: "error", seq, tool, first: firstLine(error) });
  return entries;
}

export function buildFoldCard(events: readonly FoldEvent[]): FoldCard {
  const proposals = new Map<number, { tool: string; args: Record<string, unknown> }>();
  const entries: FoldEntry[] = [];
  let step: string | null = null;
  let checkpointStart: number | null = null;
  let checkpointEnd: number | null = null;
  for (const e of events) {
    const p = parse(e);
    if (e.kind === "tool.proposed") {
      const tool = str(p["tool"]) ?? "?";
      const args = (p["args"] ?? {}) as Record<string, unknown>;
      proposals.set(e.id, { tool, args });
      if (tool === "todo" && Array.isArray(args["items"])) {
        const items = (args["items"] as Record<string, unknown>[]).map((i) => ({ content: str(i["content"]) ?? "", status: str(i["status"]) ?? "" }));
        entries.push({ kind: "todo", seq: e.seq, items });
        step = items.find((i) => i.status === "in_progress")?.content ?? step;
      }
    } else if (e.kind === "tool.result") {
      const prop = typeof p["proposalId"] === "number" ? proposals.get(p["proposalId"]) : undefined;
      const tool = str(p["tool"]) ?? prop?.tool ?? "?";
      entries.push(...resultEntries(e.seq, tool, prop?.args ?? {}, p));
    } else if (e.kind === "tool.approved" && p["humanApprovalId"] != null) {
      entries.push({ kind: "approval", seq: e.seq, tool: str(p["tool"]) ?? "?", by: "human" });
    } else if (e.kind === "tool.denied") {
      const reason = str(p["reason"]);
      entries.push({ kind: "approval", seq: e.seq, tool: str(p["tool"]) ?? "?", by: "denied", ...(reason !== undefined ? { reason: firstLine(reason) } : {}) });
    } else if (e.kind === "action.held") {
      entries.push({ kind: "approval", seq: e.seq, tool: str(p["tool"]) ?? "?", by: "denied", reason: "held for the person, not run" });
    } else if (e.kind === "verifier.passed" || e.kind === "verifier.failed") {
      const paths = Array.isArray(p["verifiedPaths"]) ? (p["verifiedPaths"] as unknown[]).filter((x): x is string => typeof x === "string") : [];
      entries.push({ kind: "verifier", seq: e.seq, ok: e.kind === "verifier.passed", paths });
    } else if (e.kind === "checkpoint.created") {
      entries.push({ kind: "checkpoint", seq: e.seq, label: str(p["label"]) ?? "?" });
      checkpointStart ??= e.seq;
      checkpointEnd = e.seq;
    }
  }
  const seqs = events.map((e) => e.seq);
  return {
    seqFrom: seqs.length > 0 ? Math.min(...seqs) : 0,
    seqTo: seqs.length > 0 ? Math.max(...seqs) : 0,
    step,
    checkpointStart,
    checkpointEnd,
    entries,
  };
}
