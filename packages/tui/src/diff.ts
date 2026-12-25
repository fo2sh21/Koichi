import { sanitizeText } from "./sanitize.ts";

export interface DiffHunkLine {
  op: string;
  text: string;
}

export interface DiffHunk {
  header: string;
  lines: DiffHunkLine[];
}

export interface DiffFileInput {
  path: string;
  status: string;
  oldPath?: string;
  added?: number;
  removed?: number;
  hunks: DiffHunk[];
  tooLarge?: boolean;
}

const oneLine = (text: string): string => sanitizeText(text).replace(/[\r\n]/g, " ");

export function buildUnifiedDiff(files: DiffFileInput[]): string {
  const out: string[] = [];
  for (const file of files) {
    const from = file.status === "added" ? "/dev/null" : `a/${oneLine(file.oldPath ?? file.path)}`;
    const to = file.status === "deleted" ? "/dev/null" : `b/${oneLine(file.path)}`;
    out.push(`--- ${from}`, `+++ ${to}`);
    for (const hunk of file.hunks) {
      out.push(oneLine(hunk.header));
      for (const line of hunk.lines) {
        const op = line.op === "+" || line.op === "-" ? line.op : " ";
        out.push(`${op}${oneLine(line.text)}`);
      }
    }
  }
  return out.join("\n");
}
