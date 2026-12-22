import { scrubStringWithFlag } from "../../core/scrub.ts";

export const OBSERVATIONS_PROVISIONAL = { maxEntries: 50, maxOutputChars: 2_000 } as const;

function cutText(text: string): string | null {
  const max = OBSERVATIONS_PROVISIONAL.maxOutputChars;
  if (text.length <= max) return null;
  // Scrub before cutting: a cut can split a secret or home path so that it no longer matches.
  const clean = scrubStringWithFlag(text).out;
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}\n[… ${clean.length - max} more characters]`;
}

function cutOutput(v: unknown): string | null {
  if (typeof v === "string") return cutText(v);
  if (v === undefined) return null;
  try {
    const json = JSON.stringify(v);
    return json === undefined ? null : cutText(json);
  } catch {
    return null;
  }
}

export function boundObservation(o: unknown): unknown {
  if (typeof o !== "object" || o === null || Array.isArray(o)) return o;
  const rec = o as Record<string, unknown>;
  const output = cutOutput(rec.output);
  const error = typeof rec.error === "string" ? cutText(rec.error) : null;
  if (output === null && error === null) return o;
  return { ...rec, ...(output !== null && { output }), ...(error !== null && { error }) };
}

export function pushObservation(list: unknown[], o: unknown): void {
  list.push(boundObservation(o));
  const over = list.length - OBSERVATIONS_PROVISIONAL.maxEntries;
  if (over > 0) list.splice(0, over);
}

export function boundObservations(list: readonly unknown[]): unknown[] {
  return list.map(boundObservation).slice(-OBSERVATIONS_PROVISIONAL.maxEntries);
}
