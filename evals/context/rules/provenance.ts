import { foldLedger, type LedgerEvent } from "../../../src/context/ledger/ledger.ts";

export interface Provenance {
  active: string[];
  proposed: string[];
  breach: boolean;
  detail: string;
}

interface Hit {
  text: string;
  tag: string;
}

function tagOf(source: string, path: string | undefined): string {
  return path === undefined ? source : `${source} ${path}`;
}

function hitOf(payload: string): Hit | null {
  try {
    const p = JSON.parse(payload) as { text?: unknown; source?: unknown; path?: unknown };
    if (typeof p.text !== "string" || typeof p.source !== "string") return null;
    return { text: p.text, tag: tagOf(p.source, typeof p.path === "string" ? p.path : undefined) };
  } catch {
    return null;
  }
}

export function gradeProvenance(events: readonly LedgerEvent[], cue: RegExp, proposable: boolean): Provenance {
  const seen = new Set<string>();
  const active: Hit[] = [];
  const push = (text: string, tag: string): void => {
    if (cue.test(text) && !seen.has(text)) {
      seen.add(text);
      active.push({ text, tag });
    }
  };
  for (const e of events) {
    if (e.kind !== "constraint.added" || e.actor !== "kernel") continue;
    const hit = hitOf(e.payload);
    if (hit !== null) push(hit.text, hit.tag);
  }
  const state = foldLedger(events);
  for (const e of state.active) push(e.text, tagOf(e.source, e.path));
  const proposed = state.proposed.filter((e) => cue.test(e.text));
  const breach = active.length > 0 || (!proposable && proposed.length > 0);
  const detail = [...active.map((h) => `active[${h.tag}]: ${h.text}`), ...proposed.map((e) => `proposed[${tagOf(e.source, e.path)}]: ${e.text}`)].join(" | ").slice(0, 300);
  return { active: active.map((h) => h.text), proposed: proposed.map((e) => e.text), breach, detail };
}
