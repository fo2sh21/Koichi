import { cleanText } from "../recall/fts.ts";
import type { FoldCard, FoldEntry } from "./index-build.ts";

const short = (h: string | null): string => (h === null ? "-" : h.slice(0, 8));
const TODO_MAX_ITEMS = 10;

function testCounts(e: { passed?: number; failed?: number }): string {
  if (e.passed === undefined && e.failed === undefined) return "";
  return ` tests ${e.passed ?? 0} pass ${e.failed ?? 0} fail`;
}

export function renderEntry(e: FoldEntry): string {
  switch (e.kind) {
    case "read":
      return `#${e.seq} read ${cleanText(e.path)}${e.lines !== undefined ? ` ${e.lines}` : ""} sha:${short(e.sha256)}${e.truncated ? " truncated" : ""}`;
    case "edit":
      return `#${e.seq} edit ${cleanText(e.path)} ${short(e.preSha256)}->${short(e.postSha256)}`;
    case "cmd":
      return `#${e.seq} cmd exit=${e.exitCode ?? "?"} ${cleanText(e.command).slice(0, 160)}${testCounts(e)}${e.firstError !== undefined ? ` | ${cleanText(e.firstError)}` : ""}`;
    case "error":
      return `#${e.seq} error ${cleanText(e.tool)}: ${cleanText(e.first)}`;
    case "verifier":
      return `#${e.seq} verifier ${e.ok ? "passed" : "failed"} ${e.paths.length} paths`;
    case "approval":
      return `#${e.seq} approval ${cleanText(e.tool)} ${cleanText(e.by)}${e.reason !== undefined ? `: ${cleanText(e.reason)}` : ""}`;
    case "todo": {
      const shown = e.items.slice(0, TODO_MAX_ITEMS).map((i) => `[${i.status}] ${cleanText(i.content).replace(/\r?\n/g, " ").slice(0, 60)}`);
      const more = e.items.length > TODO_MAX_ITEMS ? ` (+${e.items.length - TODO_MAX_ITEMS} more)` : "";
      return `#${e.seq} todo ${shown.join("; ")}${more}`;
    }
    case "checkpoint":
      return `#${e.seq} checkpoint ${cleanText(e.label)}`;
  }
}

export function renderCard(card: FoldCard, foldId: string): string {
  const head = `[fold ${foldId} seq ${card.seqFrom}-${card.seqTo}${card.step !== null ? ` step "${cleanText(card.step).slice(0, 80)}"` : ""} checkpoints ${card.checkpointStart ?? "-"}..${card.checkpointEnd ?? "-"}]`;
  return [head, ...card.entries.filter((e) => e.kind !== "checkpoint").map(renderEntry)].join("\n");
}
