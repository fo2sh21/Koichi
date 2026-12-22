import type { SqlDb as Database } from "../../core/sqlite.ts";
import { readManifest } from "../../core/state-dir.ts";
import { scrubTranscriptItem, type TranscriptItem } from "../../core/transcript.ts";
import type { GraphManifestSpec } from "../nodes.ts";
import { hasDeliveredUserText, promptPartsFor } from "./prompt-parts.ts";
import { findLatestPlanStateRef, readPersistedState } from "./resume.ts";
import type { PersistedGraphState, PromptPart } from "./types.ts";

export interface UndeliveredInput {
  item: TranscriptItem & { kind: "user_text" };
  parts: readonly PromptPart[] | undefined;
}

const TERMINAL_KINDS = "'run.completed','run.failed','run.cancelled','run.timed_out','run.interrupted','run.done_unverified'";
const TERMINAL_STATUSES = "'succeeded','failed','cancelled','timed_out','interrupted','done_unverified'";

function hasEndedBefore(db: Database, runId: string, untilSeq: number): boolean {
  return (
    db
      .query(
        `SELECT 1 AS one FROM events WHERE run_id = ? AND seq < ? AND (kind IN (${TERMINAL_KINDS}) OR (kind = 'run.status' AND json_valid(payload) AND json_extract(payload, '$.status') IN (${TERMINAL_STATUSES}))) LIMIT 1`,
      )
      .get(runId, untilSeq) !== null
  );
}

export function entryPromptOf(manifest: Pick<GraphManifestSpec, "entryNodeId" | "nodes"> | undefined): string | undefined {
  if (!manifest || !Array.isArray(manifest.nodes)) return undefined;
  const node = manifest.nodes.find((n) => n.id === manifest.entryNodeId) as { prompt?: unknown } | undefined;
  return typeof node?.prompt === "string" && node.prompt.trim() !== "" ? node.prompt : undefined;
}

/**
 * Returns the previous run's entry prompt (scrubbed) and its matched promptParts
 * if that prompt was never stored in `fromRunId` after its `session.handover`.
 */
export function undeliveredInput(
  db: Database,
  stateDir: string | undefined,
  fromRunId: string,
  untilSeq?: number,
): UndeliveredInput | null {
  if (!stateDir) return null;
  if (untilSeq !== undefined && !hasEndedBefore(db, fromRunId, untilSeq)) return null;
  const planRef = findLatestPlanStateRef(db, fromRunId);
  if (!planRef) return null;
  let persisted: PersistedGraphState;
  try {
    persisted = readPersistedState(readManifest<PersistedGraphState>(stateDir, planRef));
  } catch {
    return null;
  }
  const prompt = entryPromptOf(persisted.manifest);
  if (prompt === undefined) return null;
  const scrubbed = scrubTranscriptItem({ kind: "user_text", text: prompt }).item;
  if (scrubbed.kind !== "user_text") return null;
  if (hasDeliveredUserText(db, fromRunId, scrubbed)) return null;
  return { item: scrubbed, parts: promptPartsFor(prompt, persisted.promptParts) };
}
