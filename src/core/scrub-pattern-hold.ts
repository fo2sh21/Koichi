import { SECRET_VALUE_PATTERNS } from "../tools/contracts.ts";

export interface PatternHoldInfo {
  kind: "pattern";
  start: number;
  allowed: string;
}

const CANDIDATE_CHARS = Array.from({ length: 118 }, (_, i) => String.fromCharCode(i + 9)).join("");

function continuationChars(re: RegExp, probe: string, start: number): string {
  let allowed = "";
  for (const ch of CANDIDATE_CHARS) {
    const extended = probe + ch;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let extendsMatch = false;
    while ((m = re.exec(extended)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      if (m.index === start && m.index + m[0].length > probe.length) {
        extendsMatch = true;
        break;
      }
    }
    if (extendsMatch) allowed += ch;
  }
  return allowed;
}

export function findPatternHold(text: string, prevIsWord: boolean): PatternHoldInfo | null {
  const probe = prevIsWord ? `_${text}` : text;
  const offset = prevIsWord ? 1 : 0;
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let last: RegExpExecArray | null = null;
    while ((m = re.exec(probe)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      last = m;
    }
    if (!last || last.index + last[0].length !== probe.length || last.index - offset < 0) continue;
    const allowed = continuationChars(re, probe, last.index);
    if (allowed) return { kind: "pattern", start: last.index - offset, allowed };
  }
  return null;
}
