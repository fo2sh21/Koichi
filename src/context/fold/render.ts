import type { FoldCard, FoldEntry } from "./index-build.ts";

const short = (h: string | null): string => (h === null ? "-" : h.slice(0, 8));

function testCounts(e: { passed?: number; failed?: number }): string {
  if (e.passed === undefined && e.failed === undefined) return "";
  return ` tests ${e.passed ?? 0} pass ${e.failed ?? 0} fail`;
}

export function renderEntry(e: FoldEntry): string {
  switch (e.kind) {
    case "read":
      return `#${e.seq} read ${e.path}${e.lines !== undefined ? ` ${e.lines}` : ""} sha:${short(e.sha256)}${e.truncated ? " truncated" : ""}`;
    case "edit":
      return `#${e.seq} edit ${e.path} ${short(e.preSha256)}->${short(e.postSha256)}`;
    case "cmd":
      return `#${e.seq} cmd exit=${e.exitCode ?? "?"} ${e.command.slice(0, 160)}${testCounts(e)}${e.firstError !== undefined ? ` | ${e.firstError}` : ""}`;
    case "error":
      return `#${e.seq} error ${e.tool}: ${e.first}`;
    case "verifier":
      return `#${e.seq} verifier ${e.ok ? "passed" : "failed"} ${e.paths.length} paths`;
    case "approval":
      return `#${e.seq} approval ${e.tool} ${e.by}${e.reason !== undefined ? `: ${e.reason}` : ""}`;
    case "todo":
      return `#${e.seq} todo ${e.items.map((i) => `[${i.status}] ${i.content.slice(0, 60)}`).join("; ")}`;
    case "checkpoint":
      return `#${e.seq} checkpoint ${e.label}`;
  }
}

export function renderCard(card: FoldCard, foldId: string): string {
  const head = `[fold ${foldId} seq ${card.seqFrom}-${card.seqTo}${card.step !== null ? ` step "${card.step.slice(0, 80)}"` : ""} checkpoints ${card.checkpointStart ?? "-"}..${card.checkpointEnd ?? "-"}]`;
  return [head, ...card.entries.filter((e) => e.kind !== "checkpoint").map(renderEntry)].join("\n");
}
