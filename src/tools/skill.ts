import { z } from "zod";
import { escapeSkillText, skillListText } from "../skills/list.ts";
import { deriveValidate, type ToolDef } from "./contracts.ts";

export const skillInputSchema = z.strictObject({
  name: z.string().min(1).max(128).optional(),
  query: z.string().max(512).optional(),
});

export const SKILL_LIST_WINDOW_TOKENS = 100_000;
const SEARCH_LIMIT = 10;

function formatSearchResults(matches: readonly { name: string; description: string }[]): string {
  if (matches.length === 0) return "No matching skills found.";
  const lines = matches.map((s) => {
    const name = escapeSkillText(s.name.replace(/\s+/g, " ").trim());
    const desc = escapeSkillText(s.description.replace(/\s+/g, " ").trim());
    return desc.length > 0 ? `- ${name}: ${desc}` : `- ${name}`;
  });
  return `<untrusted-skills>\n${lines.join("\n")}\n</untrusted-skills>`;
}

export const skillTool: ToolDef = {
  name: "skill",
  version: "1.0.0",
  description: "List, search, or open available skills. Omit arguments to list, pass query to search (up to 10 matches), or pass name to open a skill.",
  inputSchema: skillInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  reversibility: "reversible",
  outputSource: "project_file",
  validate: deriveValidate(skillInputSchema, () => null),
  run: (args, ctx) => {
    const skills = ctx.skills;
    if (!skills) throw new Error("skills are not available in this run");
    const a = args as z.infer<typeof skillInputSchema>;
    if (a.name !== undefined) {
      const opened = skills.open(a.name, undefined, "model");
      if (!opened.ok) throw new Error(opened.reason);
      ctx.onSkillOpened?.({ name: opened.skill.name, hash: opened.hash, who: "model" });
      return opened.text;
    }
    const touched = ctx.touchedPaths ?? [];
    if (a.query !== undefined) {
      return formatSearchResults(skills.search(a.query, SEARCH_LIMIT, touched));
    }
    const list = skillListText({
      skills: skills.listable(touched),
      windowTokens: SKILL_LIST_WINDOW_TOKENS,
      opens: ctx.skillOpens,
      pinned: skills.pins(),
      own: skills.own(),
    });
    return list.length > 0 ? list : "No skills available.";
  },
};
