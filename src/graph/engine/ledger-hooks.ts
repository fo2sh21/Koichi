import { chainHops } from "../../context/fold/hops.ts";
import {
  absentInstructionFileStatus,
  readInstructionFiles,
  type InstructionFile,
  type InstructionFileStatus,
} from "../../context/instruction-files.ts";
import { extractImperatives, extractUserRules, FILE_RULES_PER_FILE, USER_RULES_PER_MESSAGE } from "../../context/ledger/extract.ts";
import { foldLedger, nextLedgerId, type LedgerEvent, type LedgerState } from "../../context/ledger/ledger.ts";
import {
  addLedgerEntry,
  chainSeqOf,
  ledgerEvents,
  proposeLedgerEntry,
  readLedger,
  retireLedgerEntry,
  type NewEntry,
} from "../../context/ledger/store.ts";
import { toolOutputRules } from "../../context/ledger/tool-rules.ts";
import { appendEvent, scrubSecrets } from "../../core/event-log.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import { scrubTranscriptItem, type TranscriptEntry, type TranscriptItem } from "../../core/transcript.ts";
import type { RunContext } from "./run-context.ts";
import type { PromptPart } from "./types.ts";

export function ledgerEnabled(rc: Pick<RunContext, "opts">): boolean {
  return rc.opts.codeGraph?.ledger === true;
}

export function hasHumanMessage(inputs: readonly TranscriptEntry[], promptParts?: readonly PromptPart[]): boolean {
  if (!inputs.some((e) => e.source === "user" && e.item.kind === "user_text")) return false;
  if (promptParts?.some((p) => p.origin === "agent") === true) {
    return promptParts.some((p) => p.origin === "human" && p.text.trim() !== "");
  }
  return true;
}

export function instructionFileHashes(files: readonly InstructionFile[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of files) out[f.path] = sha256Hex(f.content);
  return out;
}

function sameHashes(a: Record<string, string> | null, b: Record<string, string>): boolean {
  if (a === null) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => a[k] === b[k]);
}

function lastInstructionHashes(rc: Pick<RunContext, "db" | "runId">): Record<string, string> | null {
  const hops = chainHops(rc.db, rc.runId);
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    const row = rc.db
      .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'ledger.instruction_hashes' AND actor = 'kernel' AND seq < ? ORDER BY seq DESC LIMIT 1")
      .get(hop.runId, hop.until) as { payload: string } | null;
    if (!row) continue;
    try {
      const p = JSON.parse(row.payload) as { hashes?: unknown };
      if (typeof p.hashes === "object" && p.hashes !== null && !Array.isArray(p.hashes)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(p.hashes)) {
          if (typeof v === "string") out[k] = v;
        }
        return out;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function firstInstructionCall(rc: Pick<RunContext, "db" | "runId">, transcript: readonly TranscriptItem[]): boolean {
  return lastInstructionHashes(rc) === null && !transcript.some((i) => i.kind === "assistant");
}

export function recordInstructionHashes(rc: Pick<RunContext, "db" | "runId" | "opts">, files: readonly InstructionFile[]): void {
  if (!ledgerEnabled(rc)) return;
  const hashes = instructionFileHashes(files);
  if (sameHashes(lastInstructionHashes(rc), hashes)) return;
  appendEvent(rc.db, rc.runId, "ledger.instruction_hashes", { hashes }, { actor: "kernel" });
}

export function syncInstructionFilesAtEnd(rc: Pick<RunContext, "db" | "runId" | "opts">): void {
  if (!ledgerEnabled(rc) || rc.opts.profile?.instructionFiles === "off") return;
  const files = readInstructionFiles(rc.opts.projectRoot, { stateDir: rc.opts.stateDir, harnessRoot: rc.opts.harnessRoot });
  syncFileRules(rc, files, { add: false, retire: false });
  recordInstructionHashes(rc, files);
}

function humanText(parts: readonly PromptPart[]): string {
  const human = parts.filter((p) => p.origin === "human").map((p) => p.text);
  const item = scrubTranscriptItem({ kind: "user_text", text: human.join("\n\n") }).item;
  return item.kind === "user_text" ? item.text : "";
}

// `stored` are the scrubbed items as logged; the raw entries carry only the source. `promptParts` says who wrote each piece of the prompt.
export function recordUserRules(
  rc: Pick<RunContext, "db" | "runId" | "opts">,
  seq: number,
  entries: readonly TranscriptEntry[],
  stored: readonly TranscriptItem[],
  promptParts?: readonly PromptPart[],
): void {
  if (!ledgerEnabled(rc)) return;
  const fromAgent = promptParts?.some((p) => p.origin === "agent") === true;
  const text = fromAgent ? humanText(promptParts!) : "";
  const program = promptParts?.find((p) => p.program !== undefined)?.program;
  let chainSeq: number | undefined;
  entries.forEach((entry, i) => {
    const item = stored[i];
    if (entry.source !== "user" || item?.kind !== "user_text") return;
    const body = fromAgent ? text : item.text;
    for (const rule of extractUserRules(body, USER_RULES_PER_MESSAGE)) {
      chainSeq ??= chainSeqOf(rc.db, rc.runId, seq);
      addLedgerEntry(
        rc.db,
        rc.runId,
        { runId: rc.runId },
        { kind: "rule", text: rule, source: "user_message", seq: chainSeq, ...(program !== undefined ? { program } : {}) },
      );
    }
  });
}

type FileRuleOp =
  | { op: "retire"; id: string }
  | { op: "add"; entry: NewEntry }
  | { op: "propose"; entry: Omit<NewEntry, "source" | "confirmed"> };

export interface FileRulePlan {
  preview: LedgerState;
  commit(): void;
}

export interface FileRulePermissions {
  add: boolean;
  retire: boolean;
}

export function planFileRules(
  rc: Pick<RunContext, "db" | "runId" | "opts">,
  files: readonly InstructionFile[],
  permissions: boolean | FileRulePermissions = false,
): FileRulePlan {
  const mayAdd = typeof permissions === "boolean" ? permissions : permissions.add;
  const mayRetire = typeof permissions === "boolean" ? permissions : permissions.retire;
  const scope = { runId: rc.runId };
  const state = readLedger(rc.db, scope);
  const plan: FileRulePlan = { preview: state, commit() {} };
  if (!ledgerEnabled(rc)) return plan;
  const last = lastInstructionHashes(rc);
  const curHashes = instructionFileHashes(files);
  const filesByPath = new Map(files.map((f) => [f.path, f]));
  const wanted = new Map(files.map((f) => [f.path, extractImperatives(f.content, FILE_RULES_PER_FILE).map((t) => String(scrubSecrets(t)))]));
  const fullWanted = new Map(files.map((f) => [f.path, extractImperatives(f.content, Number.POSITIVE_INFINITY).map((t) => String(scrubSecrets(t)))]));
  const statusOf = (path: string): InstructionFileStatus => {
    const f = filesByPath.get(path);
    if (f) return f.status ?? (f.truncated ? "truncated" : "ok");
    return absentInstructionFileStatus(rc.opts.projectRoot, path);
  };
  const paths = new Set([...Object.keys(last ?? {}), ...Object.keys(curHashes)]);
  const changed = new Set<string>();
  for (const path of paths) {
    if (last === null || last[path] !== curHashes[path]) changed.add(path);
  }
  const retireIds: string[] = [];
  if (mayRetire) {
    for (const e of state.active) {
      if (e.source !== "instruction_file" || e.confirmed) continue;
      const path = e.path ?? "";
      const status = statusOf(path);
      if (status === "truncated" || status === "unreadable") continue;
      if (status === "ok" && (fullWanted.get(path)?.includes(e.text) ?? false)) continue;
      retireIds.push(e.id);
    }
  }
  if (changed.size === 0 && retireIds.length === 0) return plan;

  const base = ledgerEvents(rc.db, scope);
  let maxId = 0;
  for (const e of base) if (e.id > maxId) maxId = e.id;
  const planned: LedgerEvent[] = [];
  const ops: FileRuleOp[] = [];
  const preview = (): LedgerState => foldLedger([...base, ...planned]);
  const stage = (kind: string, payload: object): void => {
    planned.push({ id: maxId + planned.length + 1, kind, actor: "kernel", payload: JSON.stringify(payload) });
  };

  for (const id of retireIds) {
    ops.push({ op: "retire", id });
    stage("constraint.retired", { id, by: "instruction_file" });
  }
  let seq: number | undefined;
  for (const path of changed) {
    const rules = wanted.get(path);
    if (!rules) continue;
    for (const text of rules) {
      seq ??= chainSeqOf(rc.db, rc.runId, lastSeq(rc));
      const cur = preview();
      if (mayAdd) {
        const entry: NewEntry = { kind: "rule", text, source: "instruction_file", seq, path };
        if (cur.active.some((e) => e.kind === entry.kind && e.text === entry.text && e.source === entry.source && e.path === entry.path)) continue;
        ops.push({ op: "add", entry });
        stage("constraint.added", { id: nextLedgerId(cur), ...entry });
      } else {
        if (cur.everProposed.has(text) || cur.active.some((e) => e.text === text)) continue;
        const entry = { kind: "rule" as const, text, seq, path };
        ops.push({ op: "propose", entry });
        stage("constraint.proposed", { id: nextLedgerId(cur), ...entry, source: "instruction_file" });
      }
    }
  }
  return {
    preview: preview(),
    commit() {
      for (const op of ops) {
        if (op.op === "retire") retireLedgerEntry(rc.db, rc.runId, scope, op.id, "instruction_file");
        else if (op.op === "add") addLedgerEntry(rc.db, rc.runId, scope, op.entry);
        else proposeLedgerEntry(rc.db, rc.runId, scope, op.entry, "instruction_file");
      }
    },
  };
}

export function syncFileRules(
  rc: Pick<RunContext, "db" | "runId" | "opts">,
  files: readonly InstructionFile[],
  permissions: boolean | FileRulePermissions = false,
): void {
  planFileRules(rc, files, permissions).commit();
}

function lastSeq(rc: Pick<RunContext, "db" | "runId">): number {
  const row = rc.db.query("SELECT MAX(seq) AS m FROM events WHERE run_id = ?").get(rc.runId) as { m: number | null };
  return row.m ?? 0;
}

export function proposeToolRules(
  rc: Pick<RunContext, "db" | "runId" | "opts">,
  toolName: string,
  args: unknown,
  output: unknown,
  abs: string | undefined,
  effectClass: string | undefined,
  external: boolean,
): void {
  if (!ledgerEnabled(rc)) return;
  try {
    const found = toolOutputRules({ toolName, args, output, abs, projectRoot: rc.opts.projectRoot, effectClass, external });
    if (!found) return;
    let seq: number | undefined;
    for (const text of found.rules) {
      seq ??= chainSeqOf(rc.db, rc.runId, lastSeq(rc));
      proposeLedgerEntry(rc.db, rc.runId, { runId: rc.runId }, { kind: "rule", text, seq, path: found.path });
    }
  } catch {}
}
