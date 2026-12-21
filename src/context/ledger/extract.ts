const OPENER = String.raw`^(?:(?:please|and|also|so|but|ok|okay|remember|no)[,:]?\s+)*`;
const LEAD = new RegExp(String.raw`${OPENER}(?:always|never(?!\s+mind\b)|don['’]t(?!\s+worry\b)|do not(?!\s+worry\b)|make sure|avoid|stop)\b`, "i");
// "We cannot X" reports a problem (pasted tickets say it constantly); only "you cannot X" forbids something.
const ADDRESSED = new RegExp(
  String.raw`${OPENER}(?:(?:you|we)\s+(?:must|mustn['’]t|should never|shall not|always|never|don['’]t|do not)|you\s+(?:cannot|can['’]t))\b`,
  "i",
);
const SCOPED = new RegExp(
  String.raw`\b(?:yet|for now|until|while (?:I|we|you)|during (?:this|the current)|at the moment|right now|today|this time|in this step|for this turn|for this task|on this branch|in this PR|before (?:any|we|you|coding|writing|starting|implementing)|just (?:tell|show|explain|answer|list|describe|report))\b|${OPENER}first\b`,
  "i",
);
const MESSAGE_SCOPED = /\bbefore (?:any code|coding|writing (?:any )?code|(?:you|we) (?:write|code|start (?:coding|writing|implementing)))\b/i;
const QUOTED = /"[^"]*"|“[^”]*”/g;
const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;
const BULLET = /^(?:[-*+•]\s+|\d+[.)]\s+)/;
const LABELLED = new RegExp(String.raw`${OPENER}(?:(?:ground rule|house rule|one rule for this work|rule for [^:;.!?]+|rule)\s*:\s*\S|(?:from now on|from here on)\b|going forward,)`, "i");
const MIN_CHARS = 6;
const MAX_CHARS = 400;

function stripMultilineQuotes(lines: string[]): string[] {
  const out: string[] = [];
  let open: { quote: '"' | "“"; startOut: number; prefix: string } | null = null;
  for (const line of lines) {
    let pos = 0;
    let buf = "";
    while (pos < line.length) {
      if (open !== null) {
        const end = line.indexOf(open.quote === '"' ? '"' : "”", pos);
        if (end < 0) break;
        out.length = open.startOut;
        if (open.prefix.trim()) out.push(open.prefix);
        open = null;
        pos = end + 1;
        continue;
      }
      const nextStraight = line.indexOf('"', pos);
      const nextCurly = line.indexOf("“", pos);
      const isStraight = nextStraight >= 0 && (nextCurly < 0 || nextStraight < nextCurly);
      const idx = isStraight ? nextStraight : nextCurly;
      if (idx < 0) {
        buf += line.slice(pos);
        break;
      }
      const q: '"' | "“" = isStraight ? '"' : "“";
      const end = line.indexOf(q === '"' ? '"' : "”", idx + 1);
      if (end >= 0) {
        buf += line.slice(pos, end + 1);
        pos = end + 1;
        continue;
      }
      open = { quote: q, startOut: out.length, prefix: buf + line.slice(pos, idx) };
      buf = "";
      break;
    }
    out.push(open === null ? buf : line);
  }
  return out;
}

function sentences(text: string): string[] {
  const kept: string[] = [];
  let fence: { char: string; len: number } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    if (fence !== null) {
      const close = raw.match(FENCE_CLOSE);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len) fence = null;
      continue;
    }
    const open = raw.match(FENCE_LINE);
    if (open) {
      const marker = open[1]!;
      if (!open[2]!.includes(marker)) fence = { char: marker[0]!, len: marker.length };
      continue;
    }
    kept.push(raw);
  }
  const out: string[] = [];
  for (const raw of stripMultilineQuotes(kept)) {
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
