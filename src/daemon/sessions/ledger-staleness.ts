import { readInstructionFiles } from "../../context/instruction-files.ts";
import { scrubSecrets } from "../../core/event-log.ts";
import type { LedgerEntry, LedgerState } from "../../context/ledger/ledger.ts";

export interface StaleRuleOptions {
  projectRoot?: string;
  stateDir?: string;
}

export function staleRuleNote(
  entry: LedgerEntry,
  state: LedgerState,
  opts: StaleRuleOptions,
): string | undefined {
  if (entry.source !== "instruction_file" || entry.confirmed) return;
  const path = entry.path;
  if (path === undefined) return;
  if (!state.proposed.some((p) => p.source === "instruction_file" && p.path === path)) return;
  if (opts.projectRoot === undefined || opts.projectRoot === "") return;
  const files = readInstructionFiles(opts.projectRoot, { stateDir: opts.stateDir });
  const file = files.find((f) => f.path === path);
  if (file?.truncated) return;
  if (file !== undefined && (file.content.includes(entry.text) || String(scrubSecrets(file.content)).includes(entry.text))) return;
  return `(no longer in ${path}; stays until you answer the proposal)`;
}
