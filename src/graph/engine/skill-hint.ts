import { appendEvent } from "../../core/event-log.ts";
import type { TranscriptEntry, TranscriptItem } from "../../core/transcript.ts";
import { hintSkills, renderSkillHint } from "../../skills/hint.ts";
import { touchedRelativePaths } from "../../skills/skill-paths.ts";
import { hasHumanMessage } from "./ledger-hooks.ts";
import type { RunContext } from "./run-context.ts";
import { skillAllowed } from "./skill-entries.ts";
import { liveOpenedSkillNames } from "./skill-reopen.ts";
import type { PromptPart } from "./types.ts";

export interface SkillHintPlan {
  names: string[];
  text?: string;
  /** Call inside record() transaction when the hinted request is logged. */
  record: () => void;
}

function humanHintMessage(inputs: readonly TranscriptEntry[], promptParts?: readonly PromptPart[]): string {
  if (promptParts?.some((p) => p.origin === "agent") === true) {
    return promptParts
      .filter((p) => p.origin === "human")
      .map((p) => p.text)
      .join("\n\n");
  }
  return inputs
    .filter((e) => e.source === "user" && e.item.kind === "user_text")
    .map((e) => (e.item.kind === "user_text" ? e.item.text : ""))
    .join("\n\n");
}

/**
 * Off by default (`skills.hint`). Computes the optional tail hint for a new
 * human message against listable skills that are not already open.
 */
export function prepareSkillHint(
  rc: RunContext,
  inputs: readonly TranscriptEntry[],
  seen: readonly TranscriptItem[],
  promptParts?: readonly PromptPart[],
): SkillHintPlan {
  const none: SkillHintPlan = { names: [], record: () => {} };
  const { opts } = rc;
  if (opts.skillChecks?.hint !== true) return none;
  if (!opts.skills || !skillAllowed(opts)) return none;
  if (!hasHumanMessage(inputs, promptParts)) return none;
  const message = humanHintMessage(inputs, promptParts);
  if (message.trim() === "") return none;

  const touched = touchedRelativePaths(seen, opts.projectRoot);
  const opened = liveOpenedSkillNames(seen);
  const skills = opts.skills.listable(touched).filter((skill) => !opened.has(skill.name));
  const names = hintSkills(message, skills);
  if (names.length === 0) return none;
  const text = renderSkillHint(names);
  if (!text) return none;
  return {
    names,
    text,
    record: () => {
      appendEvent(rc.db, rc.runId, "skill.hinted", { names: [...names] }, { actor: "kernel" });
    },
  };
}
