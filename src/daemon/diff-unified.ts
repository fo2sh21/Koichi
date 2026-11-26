import type { DiffFileValue, DiffHunkValue, DiffLineValue } from "./diff-parse.ts";

const CONTEXT_LINES = 3;
const MAX_MYERS_D = 2000;

export function splitDiffLines(text: string): string[] {
  if (text.length === 0) return [];
  const trimmed = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  return trimmed.split(/\r?\n/);
}

function myersOps(a: readonly string[], b: readonly string[]): DiffLineValue[] | null {
  const n = a.length;
  const m = b.length;
  const maxD = Math.min(n + m, MAX_MYERS_D);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= maxD; d++) {
    const snap = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!;
      } else {
        x = v[k - 1 + offset]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      snap[k + d] = x;
      if (x >= n && y >= m) {
        trace.push(snap);
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
    trace.push(snap);
  }
  if (foundD < 0) return null;

  const rev: DiffLineValue[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d - 1]!;
    const prevOff = d - 1;
    const k = x - y;
    const goDown = k === -d || (k !== d && prev[k - 1 + prevOff]! < prev[k + 1 + prevOff]!);
    const prevK = goDown ? k + 1 : k - 1;
    const prevX = prev[prevK + prevOff]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      rev.push({ op: " ", text: a[x]! });
    }
    if (goDown) {
      y--;
      rev.push({ op: "+", text: b[y]! });
    } else {
      x--;
      rev.push({ op: "-", text: a[x]! });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    rev.push({ op: " ", text: a[x]! });
  }
  rev.reverse();
  return rev;
}

export function computeUnifiedHunks(oldLines: readonly string[], newLines: readonly string[]): DiffHunkValue[] {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const aMid = oldLines.slice(prefix, oldLines.length - suffix);
  const bMid = newLines.slice(prefix, newLines.length - suffix);
  if (aMid.length === 0 && bMid.length === 0) return [];

  let midOps: DiffLineValue[] | null;
  if (aMid.length === 0) {
    midOps = bMid.map((text) => ({ op: "+", text }));
  } else if (bMid.length === 0) {
    midOps = aMid.map((text) => ({ op: "-", text }));
  } else {
    midOps = myersOps(aMid, bMid);
    if (!midOps) {
      midOps = [
        ...aMid.map((text): DiffLineValue => ({ op: "-", text })),
        ...bMid.map((text): DiffLineValue => ({ op: "+", text })),
      ];
    }
  }

  const leadStart = Math.max(0, prefix - CONTEXT_LINES);
  const trailLen = Math.min(suffix, CONTEXT_LINES);
  const ops: DiffLineValue[] = [
    ...oldLines.slice(leadStart, prefix).map((text): DiffLineValue => ({ op: " ", text })),
    ...midOps,
    ...oldLines
      .slice(oldLines.length - suffix, oldLines.length - suffix + trailLen)
      .map((text): DiffLineValue => ({ op: " ", text })),
  ];

  const oldBefore: number[] = new Array(ops.length);
  const newBefore: number[] = new Array(ops.length);
  let oldPos = leadStart;
  let newPos = leadStart;
  const ranges: Array<[number, number]> = [];

  for (let i = 0; i < ops.length; i++) {
    oldBefore[i] = oldPos;
    newBefore[i] = newPos;
    const op = ops[i]!.op;
    if (op !== "+") oldPos++;
    if (op !== "-") newPos++;
    if (op !== " ") {
      const s = Math.max(0, i - CONTEXT_LINES);
      const e = Math.min(ops.length - 1, i + CONTEXT_LINES);
      const last = ranges[ranges.length - 1];
      if (last && s <= last[1] + 1) {
        last[1] = Math.max(last[1], e);
      } else {
        ranges.push([s, e]);
      }
    }
  }

  return ranges.map(([s, e]) => {
    const lines = ops.slice(s, e + 1);
    let oldCount = 0;
    let newCount = 0;
    for (const l of lines) {
      if (l.op !== "+") oldCount++;
      if (l.op !== "-") newCount++;
    }
    const oldStart = oldCount === 0 ? oldBefore[s]! : oldBefore[s]! + 1;
    const newStart = newCount === 0 ? newBefore[s]! : newBefore[s]! + 1;
    return { header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, lines };
  });
}

export function buildAddedFile(path: string, text: string): DiffFileValue {
  const lines = splitDiffLines(text);
  return {
    path,
    status: "added",
    added: lines.length,
    removed: 0,
    hunks:
      lines.length > 0
        ? [{ header: `@@ -0,0 +1,${lines.length} @@`, lines: lines.map((line) => ({ op: "+", text: line })) }]
        : [],
  };
}

export function buildDeletedFile(path: string, text: string): DiffFileValue {
  const lines = splitDiffLines(text);
  return {
    path,
    status: "deleted",
    added: 0,
    removed: lines.length,
    hunks:
      lines.length > 0
        ? [{ header: `@@ -1,${lines.length} +0,0 @@`, lines: lines.map((line) => ({ op: "-", text: line })) }]
        : [],
  };
}

export function buildModifiedFile(path: string, oldText: string, newText: string): DiffFileValue | null {
  const hunks = computeUnifiedHunks(splitDiffLines(oldText), splitDiffLines(newText));
  if (hunks.length === 0) return null;
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.op === "+") added++;
      else if (l.op === "-") removed++;
    }
  }
  return { path, status: "modified", added, removed, hunks };
}
