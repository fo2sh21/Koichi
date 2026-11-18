import { decideLevel, resolveGovernor, type GovernorAction, type GovernorConfig, type GovernorLevel } from "../../context/governor.ts";
import { measureContext, usageBaseline } from "../../context/measure.ts";
import { projectedTranscript } from "../../core/projections.ts";
import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { TranscriptEntry } from "../../core/transcript.ts";
import { pinnedPrefix, runTranscript } from "./provider-turn.ts";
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

export function reminderNote(cfg: GovernorConfig): TranscriptEntry {
  const n = Math.round(cfg.reminderTokens / 1000);
  return {
    source: "harness",
    item: {
      kind: "note",
      text: `This conversation is past ${n}k tokens, where models work less reliably. Finish the current plan step; the harness will then replace the conversation so far with a summary.`,
    },
  };
}

export function checkGovernor(rc: RunContext): GovernorCheck {
  let fired = rc.governorFired;
  if (fired === null) {
    fired = firedLevelFromLog(rc.db, rc.runId);
    rc.governorPending = fired;
    rc.governorFired = fired;
  }
  const tokens = governorTokens(rc);
  const d = decideLevel(governorConfig(rc), tokens, fired);
  let action: GovernorAction | undefined;
  if (d.fire) {
    action = d.action;
    appendEvent(rc.db, rc.runId, "governor.level", { level: d.level, action: d.action, tokens }, { actor: "kernel" });
    rc.governorFired = d.level;
    if (d.level > rc.governorPending) rc.governorPending = d.level;
    if (d.level === 1) rc.pendingNotes.push(reminderNote(governorConfig(rc)));
  }
  const pending = rc.governorPending;
  const compactLevel: GovernorLevel = pending === 2 || pending === 3 ? pending : pending === 1 && rc.stepEnded ? 1 : 0;
  rc.stepEnded = false;
  return { level: d.level, ...(action ? { fired: action } : {}), tokens, compactLevel };
}

export function resetGovernorStretch(rc: RunContext): void {
  rc.governorFired = 0;
  rc.governorPending = 0;
  rc.usageMark = null;
  rc.stepEnded = false;
  rc.pendingNotes = rc.pendingNotes.filter((e) => e.item.kind !== "note");
}
