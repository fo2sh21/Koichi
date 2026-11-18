import { canonicalJson } from "../core/jcs.ts";

export type AppendOnlyResult = { ok: true } | { ok: false; reason: "system" | "tools" | "message"; index?: number };

export function checkAppendOnly(prev: Record<string, unknown>, next: Record<string, unknown>): AppendOnlyResult {
  if (canonicalJson(prev.tools ?? null) !== canonicalJson(next.tools ?? null)) return { ok: false, reason: "tools" };
  const pm = prev.messages as readonly unknown[];
  const nm = next.messages as readonly unknown[];
  if (canonicalJson(pm[0]) !== canonicalJson(nm[0])) return { ok: false, reason: "system" };
  for (let i = 1; i < pm.length; i++) {
    if (i >= nm.length || canonicalJson(pm[i]) !== canonicalJson(nm[i])) return { ok: false, reason: "message", index: i };
  }
  return { ok: true };
}
