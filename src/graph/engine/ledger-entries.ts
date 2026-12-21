import { LEDGER_HEADING, renderLedger, type LedgerState } from "../../context/ledger/ledger.ts";
import { readLedger } from "../../context/ledger/store.ts";
import { scrubTranscriptItem, type TranscriptEntry, type TranscriptItem } from "../../core/transcript.ts";
import type { RunContext } from "./run-context.ts";

const EMPTY = `${LEDGER_HEADING}: none. Every earlier entry was retired; this replaces any earlier copy.`;

function newestLedgerNote(items: readonly TranscriptItem[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.kind === "note" && item.text.startsWith(LEDGER_HEADING)) return item.text;
  }
  return undefined;
}

// Compared in stored form: the transcript is scrubbed on ingest, so the raw render would never match and re-emit every turn.
export function ledgerEntries(rc: Pick<RunContext, "db" | "runId">, items: readonly TranscriptItem[], ledger?: LedgerState): TranscriptEntry[] {
  const rendered = renderLedger((ledger ?? readLedger(rc.db, { runId: rc.runId })).active);
  const last = newestLedgerNote(items);
  if (rendered === "" && (last === undefined || last === EMPTY)) return [];
  const item = scrubTranscriptItem({ kind: "note", text: rendered === "" ? EMPTY : rendered }).item;
  if (item.kind === "note" && item.text === last) return [];
  return [{ source: "harness", item }];
}
