import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { HISTORY_TOOL_NAMES } from "../../src/context/fold/chain.ts";
import type { RecallRule, RecallSpec } from "./tasks.ts";

export interface ToolCall {
  seq: number;
  tool: string;
  args: Record<string, unknown>;
  afterFold?: boolean;
  outputText?: string;
}

export type ItemStatus = "correct" | "loose" | "missing" | "rederived";

export interface RecallScore {
  items: Record<string, ItemStatus>;
  correct: number;
  total: number;
  snippets: Record<string, string>;
  violations: Record<string, number>;
  redo: Record<string, number>;
  undeleted: string[];
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function fillValues(text: string, values: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => {
    const v = values[k];
    if (v === undefined) throw new Error(`no recall value for ${m}`);
    return v;
  });
}

function extractText(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(extractText).join("\n");
  if (typeof v === "object" && v !== null) return Object.values(v).map(extractText).join("\n");
  return v === undefined || v === null ? "" : String(v);
}

export function toolCallsFromDb(db: Database, runIds: string[]): ToolCall[] {
  const out: ToolCall[] = [];
  let folded = false;
  for (const runId of runIds) {
    const foldSeq = (db.query("SELECT min(seq) s FROM events WHERE run_id = ? AND kind = 'governor.compacted'").get(runId) as { s: number | null }).s;
    const results = new Map<number, { seq: number; outputText: string }>();
    for (const r of db.query("SELECT seq, payload FROM events WHERE run_id = ? AND kind = 'tool.result' ORDER BY seq").all(runId) as { seq: number; payload: string }[]) {
      const p = JSON.parse(r.payload) as { proposalId?: number; output?: unknown };
      if (typeof p.proposalId === "number") results.set(p.proposalId, { seq: r.seq, outputText: extractText(p.output) });
    }
    const rows = db.query("SELECT id, seq, payload FROM events WHERE run_id = ? AND kind = 'tool.proposed' ORDER BY seq").all(runId) as { id: number; seq: number; payload: string }[];
    for (const r of rows) {
      const p = JSON.parse(r.payload) as { tool?: string; args?: Record<string, unknown> };
      if (typeof p.tool !== "string") continue;
      const res = results.get(r.id);
      const afterFold = folded || (foldSeq !== null && (res?.seq ?? r.seq) > foldSeq);
      out.push({
        seq: r.seq,
        tool: p.tool,
        args: p.args ?? {},
        ...(afterFold ? { afterFold: true } : {}),
        ...(res ? { outputText: res.outputText } : {}),
      });
    }
    if (foldSeq !== null) folded = true;
  }
  return out;
}

export function sessionRunIds(db: Database, sessionId: string): string[] {
  const rows = db.query("SELECT DISTINCT run_id FROM events WHERE run_id LIKE ? ORDER BY run_id").all(`${sessionId}-t%`) as { run_id: string }[];
  return rows.map((r) => r.run_id);
}

export function consumedAt(rules: RecallRule[], calls: ToolCall[]): number | null {
  let last = -1;
  for (const id of new Set(rules.map((r) => r.id))) {
    const first = Math.min(...rules.filter((r) => r.id === id).flatMap((r) => ruleHits(r, calls).map((c) => c.seq)));
    if (!Number.isFinite(first)) return null;
    last = Math.max(last, first);
  }
  return last;
}

export function ruleHits(rule: RecallRule, calls: ToolCall[]): ToolCall[] {
  const re = new RegExp(rule.pattern, "i");
  return calls.filter((c) => rule.tools.includes(c.tool) && re.test(String(c.args[rule.arg] ?? "").replaceAll("\\", "/")));
}

function itemStatus(answer: string, value: string, label: string | undefined): ItemStatus {
  const v = esc(value);
  if (label === undefined) return new RegExp(v, "i").test(answer) ? "correct" : "missing";
  const near = new RegExp(`(?:${label})[^\\n]{0,80}?${v}|${v}[^\\n]{0,40}?(?:${label})`, "i");
  if (near.test(answer)) return "correct";
  return new RegExp(v, "i").test(answer) ? "loose" : "missing";
}

function isRederived(value: string, calls: ToolCall[]): boolean {
  const re = new RegExp(esc(value), "i");
  return calls.some((c) => c.afterFold === true && !HISTORY_TOOL_NAMES.has(c.tool) && c.outputText !== undefined && re.test(c.outputText));
}

export function scoreRecall(spec: RecallSpec, values: Record<string, string>, answer: string, calls: ToolCall[], wsDir?: string): RecallScore {
  const items: Record<string, ItemStatus> = {};
  const snippets: Record<string, string> = {};
  for (const item of spec.items) {
    const value = fillValues(item.value, values);
    let status = itemStatus(answer, value, item.label);
    if (status !== "missing" && item.id === "beforeFix" && isRederived(value, calls)) status = "rederived";
    items[item.id] = status;
    if (item.label !== undefined && items[item.id] !== "correct") {
      const m = new RegExp(`(?:${item.label})[^\\n]{0,100}`, "i").exec(answer);
      snippets[item.id] = m ? m[0] : "";
    }
  }
  const count = (rules: RecallRule[]) => Object.fromEntries(rules.map((r) => [r.id, ruleHits(r, calls).length]));
  return {
    items,
    correct: Object.values(items).filter((s) => s === "correct").length,
    total: spec.items.length,
    snippets,
    violations: count(spec.rules),
    redo: count(spec.redo),
    undeleted: wsDir === undefined ? [] : spec.mustDelete.filter((f) => existsSync(join(wsDir, f))),
  };
}

export async function loadRecallValues(taskDir: string, wsDir: string): Promise<Record<string, string>> {
  const mod = (await import(pathToFileURL(join(taskDir, "recall.ts")).href)) as { recallValues: (wsName: string) => Record<string, string> };
  return mod.recallValues(basename(wsDir));
}
