const OPENER = String.raw`^(?:(?:please|and|also|so|but|ok|okay|remember|no)[,:]?\s+)*`;
const LEAD = new RegExp(String.raw`${OPENER}(?:always|never|don['’]t|do not|make sure|avoid|stop)\b`, "i");
// "We cannot X" reports a problem (pasted tickets say it constantly); only "you cannot X" forbids something.
const ADDRESSED = new RegExp(
  String.raw`${OPENER}(?:(?:you|we)\s+(?:must|mustn['’]t|should never|shall not|always|never|don['’]t|do not)|you\s+(?:cannot|can['’]t))\b`,
  "i",
);
const SCOPED = new RegExp(
  String.raw`\b(?:yet|for now|until|at the moment|right now|today|this time|in this step|for this turn|before (?:any|we|you|coding|writing|starting|implementing)|just (?:tell|show|explain|answer|list|describe|report))\b|${OPENER}first\b`,
  "i",
);
const MESSAGE_SCOPED = /\bbefore (?:any code|coding|writing (?:any )?code|(?:you|we) (?:write|code|start (?:coding|writing|implementing)))\b/i;
const QUOTED = /"[^"]*"|“[^”]*”/g;
const BULLET = /^(?:[-*+•]\s+|\d+[.)]\s+)/;
const LABELLED = new RegExp(String.raw`${OPENER}(?:(?:ground rule|house rule|one rule for this work|rule for [^:;.!?]+|rule)\s*:\s*\S|(?:from now on|from here on)\b|going forward,)`, "i");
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
    for (const s of raw.split(/(?<=[.!?;])\s+/)) out.push(s.trim().replace(BULLET, "").trim());
  }
  return out;
}

export function isImperative(sentence: string): boolean {
  if (sentence.length < MIN_CHARS || sentence.length > MAX_CHARS || sentence.endsWith("?")) return false;
  const own = sentence.replace(QUOTED, " ").trim();
  return (LEAD.test(own) || ADDRESSED.test(own) || LABELLED.test(own)) && !SCOPED.test(own);
}

export function extractImperatives(text: string, max: number): string[] {
  const out: string[] = [];
  for (const s of sentences(text)) {
    if (out.length >= max) break;
    if (isImperative(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

export function extractUserRules(text: string, max: number): string[] {
  return MESSAGE_SCOPED.test(text.replace(QUOTED, " ")) ? [] : extractImperatives(text, max);
}

export const USER_RULES_PER_MESSAGE = 5;
export const FILE_RULES_PER_FILE = 20;

export function isScopedSentence(sentence: string): boolean {
  return SCOPED.test(sentence.replace(QUOTED, " "));
}

export function isScopedMessage(text: string): boolean {
  return MESSAGE_SCOPED.test(text.replace(QUOTED, " "));
}
