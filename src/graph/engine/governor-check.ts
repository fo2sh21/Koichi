import { decideLevel, levelAfterCompaction, resolveGovernor, type GovernorAction, type GovernorConfig, type GovernorLevel } from "../../context/governor.ts";
import { measureContext, usageBaseline } from "../../context/measure.ts";
import { projectedTranscript } from "../../core/projections.ts";
import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { TranscriptEntry } from "../../core/transcript.ts";
import { pinnedPrefix, runTranscript } from "./provider-turn.ts";
import { shouldDeferCompaction } from "./break-point-check.ts";
import type { RunContext } from "./run-context.ts";

export interface GovernorCheck {
  level: GovernorLevel;
  fired?: GovernorAction;
  tokens: number;
  compactLevel: GovernorLevel;
}

const seeded = new WeakSet<RunContext>();

export function governorConfig(rc: RunContext): GovernorConfig {
  return resolveGovernor(rc.opts.profile?.governor);
}

export function governorTokens(rc: RunContext): number {
  const transcript = runTranscript(rc);
  const prefixBytes = pinnedPrefix(rc).bytes;
  let baseline: { usage: { inputTokens: number; outputTokens: number }; itemsAfter: number } | undefined;
  if (rc.usageMark && rc.usageMark.atLength <= transcript.length) {
    baseline = { usage: rc.usageMark.usage, itemsAfter: transcript.length - rc.usageMark.atLength };
  } else if (!rc.usageMark && !seeded.has(rc)) {
    seeded.add(rc);
    const found = usageBaseline(rc.db, rc.runId);
    if (found) {
      const live = projectedTranscript(rc.db, rc.runId).filter((r) => r.superseded_by === null && r.seq > found.afterSeq).length;
      const atLength = transcript.length - live;
      if (atLength >= 0 && live <= transcript.length) {
        rc.usageMark = { usage: found.usage, atLength };
        baseline = { usage: found.usage, itemsAfter: live };
      }
    }
  }
  return measureContext({ prefixBytes, items: transcript, ...(baseline ? { baseline } : {}) }).tokens;
}

export function firedLevelFromLog(db: Database, runId: string): GovernorLevel {
  const rows = db
    .query("SELECT seq, kind, payload FROM events WHERE run_id = ? AND kind IN ('governor.level', 'governor.compacted') ORDER BY seq ASC")
    .all(runId) as { seq: number; kind: string; payload: string }[];
  let compactedAfter = -1;
  for (const row of rows) if (row.kind === "governor.compacted") compactedAfter = row.seq;
  let level: GovernorLevel = 0;
  for (const row of rows) {
    if (row.kind !== "governor.level" || row.seq <= compactedAfter) continue;
    try {
      const parsed = JSON.parse(row.payload) as { level?: unknown };
      if (parsed.level === 1 || parsed.level === 2 || parsed.level === 3) level = parsed.level;
    } catch {}
  }
  return level;
}

export const GOVERNOR_REMINDER_PREFIX = "This conversation is past ";

export function reminderNote(cfg: GovernorConfig): TranscriptEntry {
  const n = Math.round(cfg.reminderTokens / 1000);
  return {
    source: "harness",
    item: {
      kind: "note",
      text: `${GOVERNOR_REMINDER_PREFIX}${n}k tokens, where models work less reliably. Finish the current plan step; the harness will then replace the conversation so far with a summary.`,
    },
  };
}

function restoreGovernorFromLog(rc: RunContext): { fired: GovernorLevel; pending: GovernorLevel; stepEnded: boolean; emptyMark: number | null } {
  const rows = rc.db
    .query(
      "SELECT seq, kind, payload FROM events WHERE run_id = ? AND kind IN ('governor.level', 'governor.compacted', 'governor.compaction_failed', 'governor.compaction_empty', 'checkpoint.created', 'model.turn') ORDER BY seq ASC",
    )
    .all(rc.runId) as { seq: number; kind: string; payload: string }[];
  const cfg = governorConfig(rc);
  let fired: GovernorLevel = 0;
  let pending: GovernorLevel = 0;
  let stepEnded = false;
  let emptyMark: number | null = null;
  for (const row of rows) {
    let p: Record<string, unknown> = {};
    try {
      p = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {}
    if (row.kind === "governor.compacted") {
      const restored = typeof p.tokens === "number" && Number.isFinite(p.tokens) && p.tokens >= 0 ? levelAfterCompaction(cfg, p.tokens) : 0;
      fired = restored === 3 ? 2 : restored;
      pending = 0;
      stepEnded = false;
      emptyMark = null;
    } else if (row.kind === "governor.compaction_empty") {
      if (typeof p.mark === "number" && Number.isFinite(p.mark)) emptyMark = p.mark;
    } else if (row.kind === "governor.level") {
      if (p.level === 1 || p.level === 2 || p.level === 3) {
        if (p.level > fired) fired = p.level;
        if (p.level > pending) pending = p.level;
      }
    } else if (row.kind === "governor.compaction_failed") {
      if (pending === 1) stepEnded = true;
    } else if (row.kind === "checkpoint.created") {
      stepEnded = true;
    } else if (row.kind === "model.turn") {
      stepEnded = p.proposalCount === 0 && (p.brokenCallCount ?? 0) === 0;
    }
  }
  return { fired, pending, stepEnded, emptyMark };
}

export function transcriptMark(rc: RunContext): number {
  const row = rc.db
    .query("SELECT MAX(seq) AS seq FROM events WHERE run_id = ? AND kind IN ('transcript.append', 'transcript.rewrite')")
    .get(rc.runId) as { seq: number | null } | null;
  return row?.seq ?? 0;
}

export function checkGovernor(rc: RunContext): GovernorCheck {
  let fired = rc.governorFired;
  const restoredNow = fired === null;
  if (fired === null) {
    const restored = restoreGovernorFromLog(rc);
    fired = restored.fired;
    rc.governorFired = restored.fired;
    rc.governorPending = restored.pending;
    rc.emptyCompactionMark = restored.emptyMark;
    if (restored.stepEnded) rc.stepEnded = true;
  }
  const tokens = governorTokens(rc);
  const held = restoredNow ? levelAfterCompaction(governorConfig(rc), tokens) : fired;
  if (restoredNow && held < fired) {
    fired = (held > 0 ? held - 1 : 0) as GovernorLevel;
    rc.governorFired = held;
  }
  const d = decideLevel(governorConfig(rc), tokens, fired);
  if (restoredNow && d.level < rc.governorPending) rc.governorPending = d.level;
  let action: GovernorAction | undefined;
  if (d.fire) {
    action = d.action;
    appendEvent(rc.db, rc.runId, "governor.level", { level: d.level, action: d.action, tokens }, { actor: "kernel" });
    rc.governorFired = d.level;
    if (d.level > rc.governorPending) rc.governorPending = d.level;
    if (d.level === 1) rc.pendingNotes.push(reminderNote(governorConfig(rc)));
  }
  const pending = rc.governorPending;
  let compactLevel: GovernorLevel = pending === 2 || pending === 3 ? pending : pending === 1 && rc.stepEnded ? 1 : 0;
  if (compactLevel >= 1 && rc.emptyCompactionMark !== null && rc.emptyCompactionMark === transcriptMark(rc)) compactLevel = 0;
  if (compactLevel === 2 && rc.opts.codeGraph?.breakPoints === true && shouldDeferCompaction(rc, tokens)) {
    compactLevel = 0;
  }
  rc.stepEnded = false;
  return { level: d.level, ...(action ? { fired: action } : {}), tokens, compactLevel };
}

export function resetGovernorStretch(rc: RunContext): void {
  rc.governorFired = 0;
  rc.governorPending = 0;
  rc.usageMark = null;
  rc.stepEnded = false;
  rc.pendingNotes = rc.pendingNotes.filter((e) => e.item.kind !== "note" || !e.item.text.startsWith(GOVERNOR_REMINDER_PREFIX));
}
