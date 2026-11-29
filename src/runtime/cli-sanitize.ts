import { sanitizeText } from "../client/sanitize.ts";

export function sanitizeCliText(text: string): string {
  return sanitizeText(text);
}

export function sanitizedWriteErr(writeErr?: (line: string) => void): (line: string) => void {
  const inner = writeErr ?? ((line: string) => console.error(line));
  return (line: string) => inner(sanitizeText(line));
}
