import { readFileSync } from "node:fs";
import { sha256Hex } from "../core/state-dir.ts";

export type ReadSet = Record<string, string>;

export function hashFileSync(abs: string): string | null {
  try {
    return sha256Hex(readFileSync(abs));
  } catch {
    return null;
  }
}

export function readBeforeWriteReason(
  readSet: Readonly<Record<string, string>>,
  tool: "write_file" | "edit_file" | "hashline_edit",
  argsPath: string,
  abs: string,
  existed: boolean,
): string | null {
  if (tool === "write_file" && !existed) return null;
  if (readSet[abs] === undefined) return `read ${argsPath} before writing it`;
  if (hashFileSync(abs) !== readSet[abs]) return `${argsPath} changed since it was read; read it again`;
  return null;
}

export function recordToolReadSet(readSet: Record<string, string>, toolName: string, abs: string, output: unknown): void {
  if (toolName === "write_file" || toolName === "edit_file" || toolName === "hashline_edit") {
    const post = (output as { postSha256?: unknown } | null)?.postSha256;
    if (typeof post === "string") readSet[abs] = post;
    return;
  }
  if (toolName === "read_file") {
    const live = hashFileSync(abs);
    if (live !== null) readSet[abs] = live;
  }
}
