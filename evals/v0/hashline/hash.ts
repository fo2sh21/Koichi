import { sha256Hex } from "../../../src/core/state-dir.ts";

export function lineHash(line: string): string {
  return sha256Hex(line).slice(0, 2);
}

export function parseRef(ref: string): { line: number; hash: string } {
  const m = /^(\d+):([0-9a-f]{2})$/i.exec(ref.trim());
  if (!m) throw new Error(`bad line ref "${ref}"; want "<n>:<hh>"`);
  const line = Number(m[1]);
  if (line < 1) throw new Error(`bad line ref "${ref}"; line numbers start at 1`);
  return { line, hash: m[2]!.toLowerCase() };
}

export function splitLines(text: string): { lines: string[]; eol: "\n" | "\r\n" } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { lines: text.split(/\r\n|\n/), eol };
}

export function joinLines(lines: string[], eol: "\n" | "\r\n"): string {
  return lines.join(eol);
}

export function prefixLines(content: string): string {
  return splitLines(content)
    .lines.map((line, i) => `${i + 1}:${lineHash(line)}|${line}`)
    .join("\n");
}
