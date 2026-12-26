import { join } from "node:path";
import { OutsideApprovals } from "../outside/approvals.ts";
import { inspectItem } from "../outside/inspect.ts";
import { outsideItem, OutsideItemError, type OutsideItem } from "../outside/item.ts";
import type { Skill } from "./types.ts";

export function skillOutsideItem(skill: Skill, projectRoot: string): OutsideItem | null {
  try {
    return outsideItem(
      "skill",
      skill.name,
      { folder: skill.dir },
      {
        layer: skill.layer,
        definedIn: join(skill.dir, "SKILL.md"),
        ...(skill.layer === "project" ? { projectRoot } : {}),
      },
    );
  } catch (err) {
    if (err instanceof OutsideItemError) return null;
    throw err;
  }
}

export function skillApprovalHash(skill: Skill, projectRoot: string): string | null {
  const item = skillOutsideItem(skill, projectRoot);
  if (!item) return null;
  try {
    return inspectItem(item, { projectRoot }).hash;
  } catch (err) {
    if (err instanceof OutsideItemError) return null;
    throw err;
  }
}

export function makeSkillApprovalCheck(stateDir: string, projectRoot: string): (skill: Skill) => boolean {
  const approvals = new OutsideApprovals(stateDir);
  return (skill: Skill): boolean => {
    const hash = skillApprovalHash(skill, projectRoot);
    if (!hash) return false;
    try {
      return approvals.isApproved("skill", skill.name, hash);
    } catch {
      return false;
    }
  };
}

export function skillOutsideItems(skills: readonly Skill[], projectRoot: string): OutsideItem[] {
  const out: OutsideItem[] = [];
  for (const skill of skills) {
    if (skill.textOnly) continue;
    const item = skillOutsideItem(skill, projectRoot);
    if (item) out.push(item);
  }
  return out;
}
