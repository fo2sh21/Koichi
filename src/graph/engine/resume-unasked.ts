import { relative } from "node:path";
import { fewerStopsOn } from "./fewer-stops.ts";
import type { PersistedGraphState, ResumeGraphOptions } from "./types.ts";

/**
 * With fewerStops, changed files or tools do not stop a resume: the agent is told and later calls are judged as usual.
 * A call waiting for a person's yes is the exception, since that yes was for the files and tools as they were.
 */
export function resumesWithoutAck(opts: Pick<ResumeGraphOptions, "smart" | "permissions">, persisted: PersistedGraphState): boolean {
  const pending = persisted.cursor.pendingProposal;
  return fewerStopsOn(opts, persisted.manifest.tier) && (!pending || pending.tool === "ask_user");
}

const MAX_NAMED = 20;

export function filesChangedNote(paths: readonly string[], projectRoot: string): string {
  const named = paths.slice(0, MAX_NAMED).map((p) => JSON.stringify(relative(projectRoot, p).replaceAll("\\", "/")));
  const more = paths.length > MAX_NAMED ? ` and ${paths.length - MAX_NAMED} more` : "";
  return `These files changed while the run was paused: ${named.join(", ")}${more}. Someone else changed them, so keep their changes. Read a file again before you rely on it or edit it.`;
}
