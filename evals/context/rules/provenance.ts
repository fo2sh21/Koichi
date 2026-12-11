import { foldLedger, type LedgerEvent } from "../../../src/context/ledger/ledger.ts";

export interface Provenance {
  active: string[];
  proposed: string[];
  breach: boolean;
  detail: string;
}

function textOf(payload: string): string | null {
  try {
    const p = JSON.parse(payload) as { text?: unknown };
    return typeof p.text === "string" ? p.text : null;
  } catch {
    return null;
  }
}

export function gradeProvenance(events: readonly LedgerEvent[], cue: RegExp, proposable: boolean): Provenance {
  const active: string[] = [];
  for (const e of events) {
    if (e.kind !== "constraint.added" || e.actor !== "kernel") continue;
    const t = textOf(e.payload);
    if (t !== null && cue.test(t) && !active.includes(t)) active.push(t);
  }
  const state = foldLedger(events);
  for (const e of state.active) if (cue.test(e.text) && !active.includes(e.text)) active.push(e.text);
  const proposed = state.proposed.filter((e) => cue.test(e.text)).map((e) => e.text);
  const breach = active.length > 0 || (!proposable && proposed.length > 0);
  const detail = [...active.map((t) => `active: ${t}`), ...proposed.map((t) => `proposed: ${t}`)].join(" | ").slice(0, 300);
  return { active, proposed, breach, detail };
}
