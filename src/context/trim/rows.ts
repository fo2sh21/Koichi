import type { FoldEvent } from "../fold/index-build.ts";
import type { LiveRow } from "../mask.ts";

export function parsePayload(e: FoldEvent): Record<string, unknown> {
  try {
    const v = JSON.parse(e.payload) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function strVal(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function groupStarts(rows: readonly LiveRow[]): { start: number; end: number }[] {
  const groups: { start: number; end: number }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.item.kind !== "assistant") continue;
    const ids = new Set(r.item.toolCalls.map((c) => c.id));
    let end = i;
    while (end + 1 < rows.length) {
      const next = rows[end + 1]!.item;
      if (next.kind !== "tool_result" || !ids.has(next.toolCallId)) break;
      end++;
    }
    groups.push({ start: i, end });
    i = end;
  }
  return groups;
}
