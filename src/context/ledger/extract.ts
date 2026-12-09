const LEAD = /^(?:(?:please|and|also|so|but|ok|okay|remember)[,:]?\s+)*(?:always|never|don['’]t|do not|must|make sure|avoid|stop)\b/i;
const ANYWHERE = /\b(?:must|must not|mustn['’]t|shall not|should never|is not allowed|are not allowed|is required|are required)\b/i;
const BULLET = /^(?:[-*+•]\s+|\d+[.)]\s+)/;
const MIN_CHARS = 6;
const MAX_CHARS = 400;

function sentences(text: string): string[] {
  const out: string[] = [];
  let fenced = false;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const s of raw.split(/(?<=[.!;])\s+/)) out.push(s.trim().replace(BULLET, "").trim());
  }
  return out;
}

export function isImperative(sentence: string): boolean {
  if (sentence.length < MIN_CHARS || sentence.length > MAX_CHARS || sentence.endsWith("?")) return false;
  return LEAD.test(sentence) || ANYWHERE.test(sentence);
}

export function extractImperatives(text: string, max: number): string[] {
  const out: string[] = [];
  for (const s of sentences(text)) {
    if (out.length >= max) break;
    if (isImperative(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

export const USER_RULES_PER_MESSAGE = 5;
export const FILE_RULES_PER_FILE = 20;
