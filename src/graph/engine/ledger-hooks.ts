import { chainHops } from "../../context/fold/hops.ts";
import { readInstructionFiles, type InstructionFile } from "../../context/instruction-files.ts";
import { extractImperatives, extractUserRules, FILE_RULES_PER_FILE, USER_RULES_PER_MESSAGE } from "../../context/ledger/extract.ts";
import { addLedgerEntry, chainSeqOf, proposeLedgerEntry, readLedger, retireLedgerEntry } from "../../context/ledger/store.ts";
import { toolOutputRules } from "../../context/ledger/tool-rules.ts";
import { appendEvent } from "../../core/event-log.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import type { TranscriptEntry, TranscriptItem } from "../../core/transcript.ts";
import type { RunContext } from "./run-context.ts";

export function ledgerEnabled(rc: Pick<RunContext, "opts">): boolean {
  return rc.opts.codeGraph?.ledger === true;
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

export function recordInstructionHashes(rc: Pick<RunContext, "db" | "runId" | "opts">, files: readonly InstructionFile[]): void {
  if (!ledgerEnabled(rc)) return;
  const hashes = instructionFileHashes(files);
  if (sameHashes(lastInstructionHashes(rc), hashes)) return;
  appendEvent(rc.db, rc.runId, "ledger.instruction_hashes", { hashes }, { actor: "kernel" });
}

export function syncInstructionFilesAtEnd(rc: Pick<RunContext, "db" | "runId" | "opts">): void {
  if (!ledgerEnabled(rc) || rc.opts.profile?.instructionFiles === "off") return;
  const files = readInstructionFiles(rc.opts.projectRoot, { stateDir: rc.opts.stateDir, harnessRoot: rc.opts.harnessRoot });
  syncFileRules(rc, files, false);
  recordInstructionHashes(rc, files);
}

// `stored` are the scrubbed items as logged; the raw entries carry only the source.
export function recordUserRules(rc: Pick<RunContext, "db" | "runId" | "opts">, seq: number, entries: readonly TranscriptEntry[], stored: readonly TranscriptItem[]): void {
  if (!ledgerEnabled(rc)) return;
  let chainSeq: number | undefined;
  entries.forEach((entry, i) => {
    const item = stored[i];
    if (entry.source !== "user" || item?.kind !== "user_text") return;
    for (const text of extractUserRules(item.text, USER_RULES_PER_MESSAGE)) {
      chainSeq ??= chainSeqOf(rc.db, rc.runId, seq);
      addLedgerEntry(rc.db, rc.runId, { runId: rc.runId }, { kind: "rule", text, source: "user_message", seq: chainSeq });
    }
  });
}

export function syncFileRules(
  rc: Pick<RunContext, "db" | "runId" | "opts">,
  files: readonly InstructionFile[],
  hasUserMessage = false,
): void {
  if (!ledgerEnabled(rc)) return;
  const scope = { runId: rc.runId };
  const last = lastInstructionHashes(rc);
  const curHashes = instructionFileHashes(files);
  const wanted = new Map(files.map((f) => [f.path, extractImperatives(f.content, FILE_RULES_PER_FILE)]));
  const paths = new Set([...Object.keys(last ?? {}), ...Object.keys(curHashes)]);
  const changed = new Set<string>();
  for (const path of paths) {
    if (last === null || last[path] !== curHashes[path]) changed.add(path);
  }
  if (changed.size === 0) return;

  if (hasUserMessage) {
    for (const e of readLedger(rc.db, scope).active) {
      if (e.source !== "instruction_file" || e.confirmed) continue;
      const path = e.path ?? "";
      if (!changed.has(path) || (wanted.get(path)?.includes(e.text) ?? false)) continue;
      retireLedgerEntry(rc.db, rc.runId, scope, e.id, "instruction_file");
    }
  }
  let seq: number | undefined;
  for (const path of changed) {
    const rules = wanted.get(path);
    if (!rules) continue;
    for (const text of rules) {
      seq ??= chainSeqOf(rc.db, rc.runId, lastSeq(rc));
      if (hasUserMessage) {
        addLedgerEntry(rc.db, rc.runId, scope, { kind: "rule", text, source: "instruction_file", seq, path });
      } else {
        proposeLedgerEntry(rc.db, rc.runId, scope, { kind: "rule", text, seq, path }, "instruction_file");
      }
    }
  }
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
