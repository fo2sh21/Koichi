import { homedir } from "node:os";
import { resolve } from "node:path";
import { isFolderTrusted } from "../config/folder-trust.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import type { OutsideItem } from "../outside/item.ts";
import { findSkills } from "../skills/find.ts";
import { makeSkillApprovalCheck, skillOutsideItems } from "../skills/skill-approval.ts";
import { SkillSet } from "../skills/skill-set.ts";
import type { SkillWarning } from "../skills/types.ts";
import { norm } from "../tools/paths.ts";

export const SKILLS_HOME_ENV = "KOICHI_SKILLS_HOME";

export interface ResolvedSkillsHome {
  home?: string;
  skippedWarning?: SkillWarning;
}

export function resolveSkillsHome(
  stateDir: string,
  env: Record<string, string | undefined> = process.env,
): ResolvedSkillsHome {
  const explicit = env[SKILLS_HOME_ENV]?.trim();
  if (explicit) return { home: resolve(explicit) };
  if (norm(resolve(stateDir)) === norm(resolve(defaultStateDir()))) {
    return { home: homedir() };
  }
  return {
    skippedWarning: {
      path: stateDir,
      message: `home skills skipped because a custom state folder is in use; set ${SKILLS_HOME_ENV} to include them`,
    },
  };
}

export function openSkillSet(opts: {
  stateDir: string;
  projectRoot: string;
  attended: boolean;
  toolNames: ReadonlySet<string>;
  env?: Record<string, string | undefined>;
}): SkillSet {
  const resolved = resolveSkillsHome(opts.stateDir, opts.env);
  const projectTrusted = isFolderTrusted(opts.stateDir, opts.projectRoot);
  return new SkillSet({
    ...(resolved.home !== undefined ? { home: resolved.home } : {}),
    projectRoot: opts.projectRoot,
    projectTrusted,
    stateDir: opts.stateDir,
    attended: opts.attended,
    toolNames: opts.toolNames,
    isApproved: makeSkillApprovalCheck(opts.stateDir, opts.projectRoot),
    ...(resolved.skippedWarning ? { extraWarnings: [resolved.skippedWarning] } : {}),
  });
}

export function skillOutsideItemsForProject(
  stateDir: string,
  projectRoot: string,
  env?: Record<string, string | undefined>,
): OutsideItem[] {
  const resolved = resolveSkillsHome(stateDir, env);
  const projectTrusted = isFolderTrusted(stateDir, projectRoot);
  const found = findSkills({
    ...(resolved.home !== undefined ? { home: resolved.home } : {}),
    projectRoot,
    projectTrusted,
  });
  return skillOutsideItems(found.skills, projectRoot);
}
