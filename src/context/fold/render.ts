import { cleanText } from "../recall/fts.ts";
import type { FoldCard, FoldEntry } from "./index-build.ts";

const short = (h: string | null): string => (h === null ? "-" : h.slice(0, 8));
const TODO_MAX_ITEMS = 10;
const line = (s: string): string => cleanText(s).replace(/[\r\n]+/g, " ").replaceAll("[", "(").replaceAll("]", ")");
const quoted = (s: string): string => line(s).replaceAll("\\", "\\\\").replaceAll('"', '\\"');

function testCounts(e: { passed?: number; failed?: number }): string {
  if (e.passed === undefined && e.failed === undefined) return "";
  return ` tests ${e.passed ?? 0} pass ${e.failed ?? 0} fail`;
}

export function renderEntry(e: FoldEntry): string {
  switch (e.kind) {
    case "read":
      return `#${e.seq} read ${line(e.path)}${e.lines !== undefined ? ` ${e.lines}` : ""} sha:${short(e.sha256)}${e.truncated ? " truncated" : ""}`;
    case "edit":
      return `#${e.seq} edit ${line(e.path)} ${short(e.preSha256)}->${short(e.postSha256)}`;
    case "cmd":
      return `#${e.seq} cmd exit=${e.exitCode ?? "?"} ${line(e.command).slice(0, 160)}${testCounts(e)}${e.firstError !== undefined ? ` | ${line(e.firstError)}` : ""}`;
    case "error":
      return `#${e.seq} error ${line(e.tool)}: ${line(e.first)}`;
    case "verifier":
      return `#${e.seq} verifier ${e.ok ? "passed" : "failed"} ${e.paths.length} paths`;
    case "approval":
      return `#${e.seq} approval ${line(e.tool)} ${line(e.by)}${e.reason !== undefined ? `: ${line(e.reason)}` : ""}`;
    case "todo": {
      const shown = e.items.slice(0, TODO_MAX_ITEMS).map((i) => `[${line(i.status)}] ${line(i.content).slice(0, 60)}`);
      const more = e.items.length > TODO_MAX_ITEMS ? ` (+${e.items.length - TODO_MAX_ITEMS} more)` : "";
      return `#${e.seq} todo ${shown.join("; ")}${more}`;
    }
    case "checkpoint":
      return `#${e.seq} checkpoint ${line(e.label)}`;
  }
}

export function renderCard(card: FoldCard, foldId: string): string {
  const head = `[fold ${foldId} seq ${card.seqFrom}-${card.seqTo}${card.step !== null ? ` step "${quoted(card.step).slice(0, 80)}"` : ""} checkpoints ${card.checkpointStart ?? "-"}..${card.checkpointEnd ?? "-"}]`;
  return [head, ...card.entries.filter((e) => e.kind !== "checkpoint").map(renderEntry)].join("\n");
}
