import { effectClassOf } from "../../tools/contracts.ts";
import { getTool } from "../../tools/registry.ts";
import { rcRegistry } from "./run-context.ts";
import type { RunContext } from "./run-context.ts";

export function noteTextForDuplicateRead(toolName: string): string {
  return `You already have the result of ${toolName} with these exact arguments; reuse the earlier output instead of calling it again.`;
}

export function maybeNoteDuplicateRead(rc: RunContext, toolName: string, sig: string, resultHash: string): void {
  const def = getTool(rcRegistry(rc), toolName);
  if (!def || effectClassOf(def) !== "read") return;
  if (!rc.callHistory.slice(0, -1).some((e) => e.sig === sig && e.resultHash === resultHash)) return;
  const text = noteTextForDuplicateRead(toolName);
  if (rc.pendingNotes.some((e) => e.item.kind === "note" && e.item.text === text)) return;
  rc.pendingNotes.push({ source: "harness", item: { kind: "note", text } });
}
