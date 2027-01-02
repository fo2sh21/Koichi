import { governingWindow } from "../../context/governor.ts";
import { appendEvent } from "../../core/event-log.ts";
import { collectToolCallIds, scrubTranscriptItem, type TranscriptEntry, type TranscriptItem } from "../../core/transcript.ts";
import { check } from "../../gateway/gateway.ts";
import { skillListText } from "../../skills/list.ts";
import { skillOpenCounts } from "../../skills/skill-events.ts";
import { touchedRelativePaths } from "../../skills/skill-paths.ts";
import type { SkillOpenWho } from "../../skills/skill-set.ts";
import type { RunContext } from "./run-context.ts";
import { reopenedSkillEntries } from "./skill-reopen.ts";
import type { GraphExecutorOptions } from "./types.ts";

const SKILL_CALL_ID = /^hskill\d+_0$/;
export const DEFAULT_SKILL_WINDOW_TOKENS = 100_000;

export interface SkillOpenedRecord {
  name: string;
  hash: string;
  who: SkillOpenWho;
  args?: string;
}

export interface SkillTurnPlan {
  callEntries: TranscriptEntry[];
  listEntries: TranscriptEntry[];
  opened: SkillOpenedRecord[];
  /** Call this inside record() transaction after appending transcript items. */
  recordOpened: () => void;
}

const deliveredCallForRun = new WeakSet<RunContext>();

export function skillAllowed(opts: GraphExecutorOptions, args: Record<string, unknown> = {}): boolean {
  if (!opts.registry || !opts.registry.tools.has("skill")) return false;
  const v = check("skill", args, {
    registry: opts.registry,
    mode: opts.mode,
    projectRoot: opts.projectRoot,
    outsideRootPolicy: opts.outsideRootPolicy,
    stateDir: opts.stateDir,
    harnessRoot: opts.harnessRoot,
    approvalsAllow: opts.approvalsAllow,
    ...(opts.projectGrants ? { projectGrants: opts.projectGrants } : {}),
    ...(opts.permissions ? { permissions: opts.permissions } : {}),
  });
  return v.verdict === "allow";
}

function isSkillListCall(args: unknown): boolean {
  return typeof args === "object" && args !== null && !("name" in args) && !("query" in args);
}

export function skillListDelivered(transcript: readonly TranscriptItem[]): boolean {
  const ids = new Set<string>();
  for (const item of transcript) {
    if (item.kind !== "assistant") continue;
    for (const c of item.toolCalls) {
      if (c.name === "skill" && SKILL_CALL_ID.test(c.id) && isSkillListCall(c.args)) ids.add(c.id);
    }
  }
  return transcript.some((i) => i.kind === "tool_result" && i.ok && ids.has(i.toolCallId));
}

export function nextSkillCallId(transcript: readonly TranscriptItem[], extraUsed?: ReadonlySet<string>): string {
  const used = collectToolCallIds(transcript);
  let n = transcript.filter((i) => i.kind === "assistant").length;
  while (used.has(`hskill${n}_0`) || extraUsed?.has(`hskill${n}_0`)) n++;
  return `hskill${n}_0`;
}

export function makeSkillPair(
  transcript: readonly TranscriptItem[],
  args: Record<string, unknown>,
  content: string,
  extraUsed?: Set<string>,
): TranscriptEntry[] {
  const id = nextSkillCallId(transcript, extraUsed);
  extraUsed?.add(id);
  const result = scrubTranscriptItem({ kind: "tool_result", toolCallId: id, ok: true, content }).item;
  return [
    {
      source: "harness",
      item: {
        kind: "assistant",
        text: "",
        reasoning: [],
        toolCalls: [{ id, idGenerated: false, name: "skill", args }],
      },
    },
    { source: "project_file", item: result },
  ];
}

export function skillWindowTokens(opts: GraphExecutorOptions): number {
  const w = opts.profile?.governor ? governingWindow(opts.profile.governor) : undefined;
  return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : DEFAULT_SKILL_WINDOW_TOKENS;
}

export function skillListEntries(
  rc: RunContext,
  seen: readonly TranscriptItem[],
  extraUsed?: Set<string>,
): TranscriptEntry[] {
  const { opts } = rc;
  if (!opts.skills || skillListDelivered(seen) || !skillAllowed(opts)) return [];
  const touched = touchedRelativePaths(seen, opts.projectRoot);
  const list = skillListText({
    skills: opts.skills.listable(touched),
    windowTokens: skillWindowTokens(opts),
    opens: skillOpenCounts(rc.db, rc.runId),
    pinned: opts.skills.pins(),
    own: opts.skills.own(),
  });
  if (list.trim() === "") return [];
  return makeSkillPair(seen, {}, list, extraUsed);
}

export function skillCallEntries(
  rc: RunContext,
  seen: readonly TranscriptItem[],
  extraUsed?: Set<string>,
): { entries: TranscriptEntry[]; opened?: SkillOpenedRecord } {
  const { opts } = rc;
  if (!opts.skills || !opts.skillCall || deliveredCallForRun.has(rc)) return { entries: [] };
  if (!skillAllowed(opts, { name: opts.skillCall.name })) return { entries: [] };
  deliveredCallForRun.add(rc);
  const res = opts.skills.open(opts.skillCall.name, opts.skillCall.args, "user");
  if (!res.ok) {
    const note = scrubTranscriptItem({ kind: "note", text: res.reason }).item;
    return { entries: [{ source: "harness", item: note }] };
  }
  const opened: SkillOpenedRecord = {
    name: res.skill.name,
    hash: res.hash,
    who: "user",
    ...(opts.skillCall.args && opts.skillCall.args.trim().length > 0 ? { args: opts.skillCall.args } : {}),
  };
  return {
    entries: makeSkillPair(seen, { name: res.skill.name }, res.text, extraUsed),
    opened,
  };
}

export function prepareSkillTurn(
  rc: RunContext,
  transcript: readonly TranscriptItem[],
  inputs: readonly TranscriptEntry[],
): SkillTurnPlan {
  const extraUsed = new Set<string>();
  const baseSeen = [...transcript, ...inputs.map((e) => e.item)];
  const call = skillCallEntries(rc, baseSeen, extraUsed);
  const afterCall = [...baseSeen, ...call.entries.map((e) => e.item)];
  const listOnly = skillListEntries(rc, afterCall, extraUsed);
  const afterList = [...afterCall, ...listOnly.map((e) => e.item)];
  const reopen = reopenedSkillEntries(rc, afterList, extraUsed);
  const listEntries = [...listOnly, ...reopen.entries];
  const opened: SkillOpenedRecord[] = [
    ...(call.opened ? [call.opened] : []),
    ...reopen.opened,
  ];
  return {
    callEntries: call.entries,
    listEntries,
    opened,
    recordOpened: () => {
      for (const ev of opened) {
        appendEvent(rc.db, rc.runId, "skill.opened", ev, { actor: "kernel" });
      }
    },
  };
}
