import { sanitizeText } from "../client/sanitize.ts";
import { scrubSecretValuesOnlyWithFlag } from "../core/scrub.ts";

function sanitizeAndScrub(text: string): string {
  return scrubSecretValuesOnlyWithFlag(sanitizeText(text)).out;
}

export function sanitizeCliText(text: string): string {
  return sanitizeAndScrub(text);
}

export function sanitizedWriteErr(writeErr?: (line: string) => void): (line: string) => void {
  const inner = writeErr ?? ((line: string) => console.error(line));
  return (line: string) => inner(sanitizeAndScrub(line));
}
