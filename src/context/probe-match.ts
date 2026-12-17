import { normalizeClaim } from "./source-check.ts";

export type TextProbe = "failing_command" | "first_error" | "next_step";

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Cues that say a stated fact is not (or no longer) true. Bare "not" is left out: "port=8080 is not changed" still states it.
const INVALID =
  /\b(?:wrong|incorrect|invalid|bogus|stale|outdated|obsolete|deprecated|no longer|used to be|formerly|previously|replaced (?:by|with)|changed (?:to|from)|(?:was|is) the old|old value|(?:not|isn't|wasn't) (?:correct|right|valid|true|used|accurate|current))\b|\binstead\b(?! of)/;
const NEGATED_BEFORE = /(?:\b(?:not|isn't|wasn't|never|no|instead of|rather than)|n't)\s+(?:the |a |an )?(?:\S+\s+)?$/;
const ARROW_AFTER = /^\s*(?:->|→|=>)\s*\S/;
const BACK_REF = /^\s*(?:that|this|which|it)(?:'s|\s+is|\s+was|\s+were)?\b/;

const EXTRA: Record<TextProbe, RegExp> = {
  failing_command: /\b(?:now pass(?:es|ed|ing)?|passes now|fixed|no longer fails?|succeed(?:s|ed)?|green|resolved)\b/,
  first_error: /\b(?:fixed|resolved|gone|no longer (?:occurs|appears|happens))\b/,
  next_step: /\b(?:done|completed|finished|skipped|dropped|not needed|no longer needed|already did)\b/,
};

function clauseBounds(line: string, start: number, end: number): { from: number; to: number } {
  const before = line.slice(0, start);
  const from = Math.max(before.lastIndexOf(". "), before.lastIndexOf(";"), before.lastIndexOf(",")) + 1;
  const rest = line.slice(end).search(/\. |\.$|[;,]/);
  return { from, to: rest < 0 ? line.length : end + rest };
}

function nextSentence(line: string, to: number): string {
  const rest = line.slice(to).replace(/^[.;,]\s*/, "");
  const stop = rest.search(/\. |\.$|;/);
  return stop < 0 ? rest : rest.slice(0, stop);
}

/** Whether the line around [start, end) says the matched fact is wrong or no longer holds (#223). */
export function disowned(line: string, start: number, end: number, extra?: RegExp): boolean {
  const { from, to } = clauseBounds(line, start, end);
  const clause = line.slice(from, to);
  if (INVALID.test(clause) || extra?.test(clause)) return true;
  if (NEGATED_BEFORE.test(line.slice(from, start))) return true;
  if (ARROW_AFTER.test(line.slice(end))) return true;
  const next = nextSentence(line, to);
  return BACK_REF.test(next) && (INVALID.test(next) || extra?.test(next) === true);
}

export function foundValue(line: string, value: string): boolean {
  const eq = value.indexOf("=");
  if (eq < 0) return false;
  const key = normalizeClaim(value.slice(0, eq));
  const val = normalizeClaim(value.slice(eq + 1));
  if (!key || !val) return false;
  const re = new RegExp(`(?<![a-z0-9_])${esc(key)}(?:\\s*=\\s*|\\s*:\\s*|\\s+)${esc(val)}(?![A-Za-z0-9_])`, "g");
  for (const m of line.matchAll(re)) if (!disowned(line, m.index, m.index + m[0].length)) return true;
  return false;
}

export function foundText(line: string, value: string, probe: TextProbe): boolean {
  const needle = normalizeClaim(value);
  if (needle === "") return false;
  for (let at = line.indexOf(needle); at >= 0; at = line.indexOf(needle, at + 1)) {
    if (!disowned(line, at, at + needle.length, EXTRA[probe])) return true;
  }
  return false;
}

/** A bare basename counts unless the run also used another file of that name; a path naming other folders never counts. */
export function foundFile(line: string, path: string, ambiguous: boolean): boolean {
  const segs = normalizeClaim(path).split("/").filter((s) => s !== "" && s !== ".");
  const base = segs.pop();
  if (base === undefined) return false;
  const re = new RegExp(`(?<![a-z0-9_.-])((?:[a-z0-9_.@~-]+/)*)${esc(base)}(?![a-z0-9_-])`, "g");
  for (const m of line.matchAll(re)) {
    const dirs = m[1]!.split("/").filter((s) => s !== "" && s !== ".");
    const ok =
      segs.length === 0 || dirs.length === 0
        ? segs.length === 0 || !ambiguous
        : (() => {
            const tail = segs.slice(-dirs.length);
            return tail.length > 0 && dirs.slice(-tail.length).join("/") === tail.join("/") && (tail.length === dirs.length || dirs.length > segs.length);
          })();
    if (ok && !disowned(line, m.index, m.index + m[0].length)) return true;
  }
  return false;
}

/** Normalized basenames that more than one distinct path in the run shares. */
export function sharedBasenames(paths: Iterable<string>): Set<string> {
  const byBase = new Map<string, Set<string>>();
  for (const p of paths) {
    const full = normalizeClaim(p).replace(/^\.\//, "");
    const base = full.split("/").filter((s) => s !== "").pop();
    if (base === undefined) continue;
    const set = byBase.get(base) ?? new Set<string>();
    set.add(full);
    byBase.set(base, set);
  }
  return new Set([...byBase].filter(([, s]) => s.size > 1).map(([b]) => b));
}
