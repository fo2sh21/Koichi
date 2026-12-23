const SEP = String.raw`(?:\s|\\+[rn]){1,64}`;
const CHUNK_REST_RE = /[A-Za-z0-9+/]*={0,2}/y;
const NEXT_CHUNK_RE = new RegExp(`${SEP}[A-Za-z0-9+/]{16,}={0,2}`, "y");
const SHORT = String.raw`[A-Za-z0-9+/]{1,15}={0,2}`;
const TAIL_RE = new RegExp(`${SEP}(?:(?:${SHORT}${SEP})?-----END [A-Z ]*PRIVATE KEY-----|${SHORT}$)`, "y");

/** The private-key pattern stops after a bounded body, so a longer key is followed here up to its END line. */
export function extendPemBody(text: string, start: number, end: number): number {
  if (!text.startsWith("-----BEGIN ", start) || text.charCodeAt(end - 1) === 45) return end;
  let at = end;
  if (text.charCodeAt(at - 1) !== 61) {
    CHUNK_REST_RE.lastIndex = at;
    CHUNK_REST_RE.exec(text);
    at = CHUNK_REST_RE.lastIndex;
  }
  NEXT_CHUNK_RE.lastIndex = at;
  while (NEXT_CHUNK_RE.exec(text) !== null) at = NEXT_CHUNK_RE.lastIndex;
  TAIL_RE.lastIndex = at;
  return TAIL_RE.exec(text) === null ? at : TAIL_RE.lastIndex;
}
