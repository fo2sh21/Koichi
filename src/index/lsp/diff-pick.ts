import type { Diagnostic } from "./diff.ts";

export interface TextChange {
  before: string;
  after: string;
}

export interface LineLayout {
  hasText: boolean;
  prefix: number;
  suffix: number;
  beforeLines: number;
  afterLines: number;
  shift: number;
}

export function lineLayout(change: TextChange | undefined): LineLayout {
  if (change === undefined) {
    return { hasText: false, prefix: 0, suffix: 0, beforeLines: 0, afterLines: 0, shift: 0 };
  }
  const beforeLines = change.before.split(/\r?\n/);
  const afterLines = change.after.split(/\r?\n/);
  const limit = Math.min(beforeLines.length, afterLines.length);
  let prefix = 0;
  while (prefix < limit && beforeLines[prefix] === afterLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  return {
    hasText: true,
    prefix,
    suffix,
    beforeLines: beforeLines.length,
    afterLines: afterLines.length,
    shift: afterLines.length - beforeLines.length,
  };
}

function positionKey(line: number, column: number): string {
  return `${line}:${column}`;
}

function expectedLine(d: Diagnostic, inEdited: boolean, layout: LineLayout): number | null {
  if (!inEdited || !layout.hasText) return d.line;
  if (d.line <= layout.prefix) return d.line;
  if (d.line > layout.beforeLines - layout.suffix) return d.line + layout.shift;
  return null;
}

function isInsideChanged(line: number, inEdited: boolean, layout: LineLayout): boolean {
  if (!inEdited || !layout.hasText) return false;
  return line > layout.prefix && line <= layout.afterLines - layout.suffix;
}

function compareOrder(after: readonly Diagnostic[], a: number, b: number): number {
  if (after[a].line !== after[b].line) return after[a].line - after[b].line;
  if (after[a].column !== after[b].column) return after[a].column - after[b].column;
  return a - b;
}

export function pickOldInstances(
  before: readonly Diagnostic[],
  after: readonly Diagnostic[],
  inEdited: boolean,
  layout: LineLayout,
): boolean[] {
  const expected = new Map<string, number>();
  for (const d of before) {
    const line = expectedLine(d, inEdited, layout);
    if (line === null) continue;
    const key = positionKey(line, d.column);
    expected.set(key, (expected.get(key) ?? 0) + 1);
  }
  const old = new Array<boolean>(after.length).fill(false);
  let matched = 0;
  for (let i = 0; i < after.length; i++) {
    const d = after[i];
    const key = positionKey(d.line, d.column);
    const left = expected.get(key) ?? 0;
    if (left > 0) {
      expected.set(key, left - 1);
      old[i] = true;
      matched++;
    }
  }
  let remaining = before.length - matched;
  if (remaining <= 0) return old;
  const outside: number[] = [];
  const inside: number[] = [];
  for (let i = 0; i < after.length; i++) {
    if (old[i]) continue;
    if (isInsideChanged(after[i].line, inEdited, layout)) inside.push(i);
    else outside.push(i);
  }
  const order = (a: number, b: number): number => compareOrder(after, a, b);
  outside.sort(order);
  inside.sort(order);
  for (const i of outside) {
    if (remaining <= 0) break;
    old[i] = true;
    remaining--;
  }
  for (const i of inside) {
    if (remaining <= 0) break;
    old[i] = true;
    remaining--;
  }
  return old;
}
