export const SPILL_THRESHOLD = 8000;
export const SPILL_BANNER_PREFIX = "[output spilled: ";
const HEAD = 30;
const TAIL = 25;
const MAX_DIAGNOSTIC = 60;
const MAX_LINE = 500;
const DIAGNOSTIC = /error|warn|fail|exception|panic|traceback|assert|denied|not found|fatal/i;

function clip(line: string): string {
  return line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)} …[+${line.length - MAX_LINE} chars]` : line;
}

/** Pure: the same text and ref always give the same bytes. */
export function elide(text: string, blobRef: string): string {
  const lines = text.split("\n");
  const head = lines.slice(0, HEAD);
  const tail = lines.length > HEAD ? lines.slice(Math.max(HEAD, lines.length - TAIL)) : [];
  const middle = lines.slice(HEAD, Math.max(HEAD, lines.length - TAIL));
  const diagnostic = middle.filter((l) => DIAGNOSTIC.test(l)).slice(0, MAX_DIAGNOSTIC);
  const omitted = middle.length - diagnostic.length;
  const banner = `${SPILL_BANNER_PREFIX}${text.length} chars, ${lines.length} lines; full text in blob ${blobRef}; showing the first ${head.length} lines, ${diagnostic.length} diagnostic lines from the ${middle.length} in between, and the last ${tail.length} lines]`;
  return [
    banner,
    ...head.map(clip),
    ...(middle.length > 0 ? [`[… ${omitted} lines omitted …]`] : []),
    ...diagnostic.map(clip),
    ...tail.map(clip),
  ].join("\n");
}

const FIELD_LIMIT = 2000;

/** Tool outputs are often JSON objects whose text sits in one escaped string; shrink those strings and keep the JSON valid. */
export function spill(text: string, blobRef: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return elide(text, blobRef);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return elide(text, blobRef);
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string" && v.length > FIELD_LIMIT) {
      out[k] = elide(v, blobRef);
      changed = true;
    } else {
      out[k] = v;
    }
  }
  return changed ? JSON.stringify(out) : elide(text, blobRef);
}
