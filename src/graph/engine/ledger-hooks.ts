import { extractImperatives, USER_RULES_PER_MESSAGE } from "../../context/ledger/extract.ts";
import { addLedgerEntry, chainSeqOf } from "../../context/ledger/store.ts";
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
    for (const text of extractImperatives(item.text, USER_RULES_PER_MESSAGE)) {
      chainSeq ??= chainSeqOf(rc.db, rc.runId, seq);
      addLedgerEntry(rc.db, rc.runId, { runId: rc.runId }, { kind: "rule", text, source: "user_message", seq: chainSeq });
    }
  });
}
