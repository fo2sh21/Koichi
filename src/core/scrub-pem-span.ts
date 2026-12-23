import { PEM_PRIVATE_KEY } from "../tools/contracts.ts";

const SEP = String.raw`(?:\s|\\+[rn]){1,64}`;
const CHUNK_REST_RE = /[A-Za-z0-9+/]*={0,2}/y;
const SHORT = String.raw`[A-Za-z0-9+/]{1,15}={0,2}`;
// A terminal re-wraps key lines into a long piece and up to two short ones; more would take in ordinary words.
const SHORTS = `(?:${SHORT}${SEP}){0,2}`;
const NEXT_CHUNK_RE = new RegExp(`${SEP}${SHORTS}[A-Za-z0-9+/]{16,}={0,2}`, "y");
const TAIL_RE = new RegExp(`${SEP}(?:${SHORTS}-----END [A-Z ]*PRIVATE KEY-----|(?:${SHORT}${SEP})?${SHORT}(?=(?:${SEP})?$))`, "y");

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

/** End of the loaded secret that holds the key header at `start`, or -1 when the header is not just part of a secret. */
export function secretEndAroundHeader(text: string, start: number, secrets: Iterable<string>): number {
  PEM_PRIVATE_KEY.lastIndex = start;
  const m = PEM_PRIVATE_KEY.exec(text);
  if (m === null || m.index !== start) return -1;
  const keyEnd = extendPemBody(text, start, start + m[0].length);
  let best = -1;
  for (const secret of secrets) {
    if (!secret.includes("PRIVATE KEY-----")) continue;
    const from = Math.max(0, start - secret.length);
    let at = text.slice(from, start + secret.length).indexOf(secret);
    while (at !== -1 && from + at <= start) {
      const end = from + at + secret.length;
      if (end > keyEnd && end > best) best = end;
      at = text.slice(from, start + secret.length).indexOf(secret, at + 1);
    }
  }
  return best;
}
