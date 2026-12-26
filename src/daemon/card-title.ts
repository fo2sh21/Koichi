import { scrubSecrets } from "../core/event-log.ts";
import { sanitizeText } from "../core/text-sanitize.ts";

export const CARD_TITLE_MAX_CHARS = 4096;
const CUT_MARK = "…(cut)";
const CUTTABLE_PREFIXES = ["Arguments: ", "Why: ", "What changed: "];
const ESSENTIAL_PREFIXES = ["Warning: ", "Hash: ", "Server: ", "Tool: "];

export function cleanCardLine(raw: string): string {
  return String(scrubSecrets(sanitizeText(raw)) ?? "");
}

function isCuttable(line: string): boolean {
  return CUTTABLE_PREFIXES.some((prefix) => line.startsWith(prefix));
}

function isEssential(line: string, index: number): boolean {
  return index === 0 || ESSENTIAL_PREFIXES.some((prefix) => line.startsWith(prefix));
}

function cutTo(line: string, limit: number): string {
  if (line.length <= limit) return line;
  if (limit <= 0) return "";
  if (limit <= CUT_MARK.length) return CUT_MARK.slice(0, limit);
  let end = limit - CUT_MARK.length;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return line.slice(0, end) + CUT_MARK;
}

function shrinkLongest(lines: readonly string[], limits: number[], indexes: number[], overflow: number, floorOf: (line: string) => number): number {
  const rounds = indexes.length * indexes.length + 10;
  for (let round = 0; round < rounds && overflow > 0; round++) {
    let best = -1;
    let bestLimit = -1;
    for (const i of indexes) {
      if (limits[i]! > floorOf(lines[i]!) && limits[i]! > bestLimit) {
        best = i;
        bestLimit = limits[i]!;
      }
    }
    if (best < 0) break;
    let nextLimit = floorOf(lines[best]!);
    for (const i of indexes) {
      if (i !== best && limits[i]! < bestLimit && limits[i]! > nextLimit) nextLimit = limits[i]!;
    }
    const cut = Math.min(overflow, bestLimit - nextLimit);
    limits[best]! -= cut;
    overflow -= cut;
  }
  return overflow;
}

/** Joins approval card lines into one title that keeps Warning, Hash and identity lines whole when the long lines must be shortened. */
export function fitCardTitle(lines: readonly string[], maxChars = CARD_TITLE_MAX_CHARS): string {
  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  const limits = lines.map((line) => line.length);
  let overflow = joined.length - maxChars;
  const cuttable: number[] = [];
  const spare: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (isCuttable(lines[i]!)) cuttable.push(i);
    else if (!isEssential(lines[i]!, i)) spare.push(i);
  }
  overflow = shrinkLongest(lines, limits, cuttable, overflow, (line) => {
    const prefix = CUTTABLE_PREFIXES.find((p) => line.startsWith(p)) ?? "";
    return prefix.length + CUT_MARK.length;
  });
  if (overflow > 0) {
    overflow = shrinkLongest(lines, limits, spare, overflow, (line) => {
      const colon = line.indexOf(": ");
      return colon < 0 ? CUT_MARK.length : colon + 2 + CUT_MARK.length;
    });
  }
  const fitted = lines.map((line, i) => cutTo(line, limits[i]!));
  const out = fitted.join("\n");
  return out.length <= maxChars ? out : cutTo(out, maxChars);
}

/** Cleans, scrubs and fits a server card for a person, with an optional hash line that always survives. */
export function formatApprovalCard(rawLines: readonly unknown[], opts: { hash?: string | null; maxChars?: number } = {}): string {
  const lines: string[] = [];
  for (const raw of rawLines) if (typeof raw === "string") lines.push(cleanCardLine(raw));
  if (opts.hash) lines.push(`Hash: ${opts.hash}`);
  return fitCardTitle(lines, opts.maxChars);
}
