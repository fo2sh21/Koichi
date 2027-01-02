import { estimateTokens } from "../../context/measure.ts";
import type { TranscriptEntry, TranscriptItem } from "../../core/transcript.ts";
import { latestOpenedSkills } from "../../skills/skill-events.ts";
import { makeSkillPair, skillAllowed, type SkillOpenedRecord } from "./skill-entries.ts";
import type { RunContext } from "./run-context.ts";

export const REOPEN_PER_SKILL_TOKENS = 5_000;
export const REOPEN_TOTAL_TOKENS = 10_000;

export function liveOpenedSkillNames(transcript: readonly TranscriptItem[]): Set<string> {
  const nameByCallId = new Map<string, string>();
  for (const item of transcript) {
    if (item.kind !== "assistant") continue;
    for (const c of item.toolCalls) {
      if (c.name !== "skill") continue;
      const args = c.args as Record<string, unknown> | null;
      if (args && typeof args === "object" && typeof args.name === "string" && args.name.length > 0) {
        nameByCallId.set(c.id, args.name);
      }
    }
  }
  const present = new Set<string>();
  for (const item of transcript) {
    if (item.kind === "tool_result" && item.ok) {
      const name = nameByCallId.get(item.toolCallId);
      if (name) present.add(name);
    }
  }
  return present;
}

function hasCompactionMarker(transcript: readonly TranscriptItem[]): boolean {
  return transcript.some((i) => i.kind === "summary" || i.kind === "prior_context");
}

export function reopenedSkillEntries(
  rc: RunContext,
  seen: readonly TranscriptItem[],
  extraUsed?: Set<string>,
): { entries: TranscriptEntry[]; opened: SkillOpenedRecord[] } {
  const { opts } = rc;
  if (!opts.skills || !hasCompactionMarker(seen) || !skillAllowed(opts)) {
    return { entries: [], opened: [] };
  }
  const history = latestOpenedSkills(rc.db, rc.runId);
  if (history.length === 0) return { entries: [], opened: [] };

  const present = liveOpenedSkillNames(seen);
  const entries: TranscriptEntry[] = [];
  const opened: SkillOpenedRecord[] = [];
  let remaining = REOPEN_TOTAL_TOKENS;

  for (const ev of history) {
    if (remaining <= 0) break;
    if (present.has(ev.name)) continue;
    const maxTokens = Math.min(REOPEN_PER_SKILL_TOKENS, remaining);
    const res = opts.skills.open(ev.name, ev.args, "compaction", {
      maxTokens,
      originalWho: ev.originalWho,
      originalHash: ev.hash,
    });
    if (!res.ok) continue;
    const cost = estimateTokens(res.text);
    if (cost <= 0 || cost > remaining) continue;
    const curSeen = [...seen, ...entries.map((e) => e.item)];
    entries.push(...makeSkillPair(curSeen, { name: res.skill.name }, res.text, extraUsed));
    opened.push({
      name: res.skill.name,
      hash: res.hash,
      who: "compaction",
      ...(ev.args !== undefined ? { args: ev.args } : {}),
    });
    remaining -= cost;
  }

  return { entries, opened };
}

export function stripSkillTextForSummary(items: readonly TranscriptItem[]): TranscriptItem[] {
  const skillIds = new Set<string>();
  for (const item of items) {
    if (item.kind !== "assistant") continue;
    for (const c of item.toolCalls) {
      if (c.name === "skill") skillIds.add(c.id);
    }
  }
  if (skillIds.size === 0) return [...items];
  return items.map((item) => {
    if (item.kind === "tool_result" && skillIds.has(item.toolCallId)) {
      return { ...item, content: "[skill output omitted from summary]" };
    }
    return item;
  });
}
