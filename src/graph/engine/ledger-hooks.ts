import type { InstructionFile } from "../../context/instruction-files.ts";
import { extractImperatives, extractUserRules, FILE_RULES_PER_FILE, USER_RULES_PER_MESSAGE } from "../../context/ledger/extract.ts";
import { addLedgerEntry, chainSeqOf, proposeLedgerEntry, readLedger, retireLedgerEntry } from "../../context/ledger/store.ts";
import { toolOutputRules } from "../../context/ledger/tool-rules.ts";
import type { TranscriptEntry, TranscriptItem } from "../../core/transcript.ts";
import type { RunContext } from "./run-context.ts";

export function ledgerEnabled(rc: Pick<RunContext, "opts">): boolean {
  return rc.opts.codeGraph?.ledger === true;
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

export function syncFileRules(rc: Pick<RunContext, "db" | "runId" | "opts">, files: readonly InstructionFile[]): void {
  if (!ledgerEnabled(rc)) return;
  const scope = { runId: rc.runId };
  const wanted = new Map(files.map((f) => [f.path, extractImperatives(f.content, FILE_RULES_PER_FILE)]));
  for (const e of readLedger(rc.db, scope).active) {
    if (e.source !== "instruction_file" || (wanted.get(e.path ?? "")?.includes(e.text) ?? false)) continue;
    retireLedgerEntry(rc.db, rc.runId, scope, e.id, "instruction_file");
  }
  let seq: number | undefined;
  for (const [path, rules] of wanted) {
    for (const text of rules) {
      seq ??= chainSeqOf(rc.db, rc.runId, lastSeq(rc));
      addLedgerEntry(rc.db, rc.runId, scope, { kind: "rule", text, source: "instruction_file", seq, path });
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
