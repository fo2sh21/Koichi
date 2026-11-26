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
  hunks: DiffHunk[];
}

export function buildUnifiedDiff(files: DiffFileInput[]): string {
  const out: string[] = [];
  for (const file of files) {
    const from = file.status === "added" ? "/dev/null" : `a/${file.oldPath ?? file.path}`;
    const to = file.status === "deleted" ? "/dev/null" : `b/${file.path}`;
    out.push(`--- ${from}`, `+++ ${to}`);
    for (const hunk of file.hunks) {
      out.push(hunk.header);
      for (const line of hunk.lines) {
        out.push(line.op === "+" || line.op === "-" ? `${line.op}${line.text}` : ` ${line.text}`);
      }
    }
  }
  return out.join("\n");
}
