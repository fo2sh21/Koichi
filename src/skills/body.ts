import { join } from "node:path";
import { escapeUntrustedMarkers } from "../context/markers.ts";
import { estimateTokens } from "../context/measure.ts";
import { scrubStringWithFlag } from "../core/scrub.ts";
import type { Skill } from "./types.ts";

const DEFAULT_MAX_TOKENS = 5000;
const SKILL_FILE = "SKILL.md";

export interface SkillBodyInput {
  skill: Skill;
  args?: string;
  maxTokens?: number;
}

function escapeSkillText(text: string): string {
  return escapeUntrustedMarkers(text);
}

function escapeAttribute(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n\t]/g, " ");
}

function bodyWithArgs(body: string, args: string | undefined): string {
  const argText = typeof args === "string" ? args : "";
  const given = argText.trim().length > 0;
  if (body.includes("$ARGUMENTS")) return body.split("$ARGUMENTS").join(argText);
  if (!given) return body;
  if (body.length === 0) return `Arguments: ${argText}`;
  const separator = body.endsWith("\n") ? "" : "\n";
  return `${body}${separator}Arguments: ${argText}`;
}

export function skillBodyText(input: SkillBodyInput): string {
  const { skill } = input;
  const limit = input.maxTokens === undefined ? DEFAULT_MAX_TOKENS : input.maxTokens;
  if (!Number.isFinite(limit) || limit <= 0) return "";
  const rawBody = typeof skill.body === "string" ? skill.body : "";
  const combined = scrubStringWithFlag(bodyWithArgs(rawBody, input.args)).out;
  const dir = typeof skill.dir === "string" ? skill.dir : "";
  const safeDir = escapeSkillText(dir);
  const safeFile = escapeSkillText(join(dir, SKILL_FILE));
  const header = `<untrusted-skill name="${escapeAttribute(typeof skill.name === "string" ? skill.name : String(skill.name ?? ""))}" from="${escapeAttribute(String(skill.layer ?? ""))}">`;
  const footer = "</untrusted-skill>";
  const folderLine = `Folder: ${safeDir}`;

  const layout = (escapedBody: string, extraLines: readonly string[], withFolder: boolean): string => {
    let text = header;
    const append = (part: string): void => {
      if (part.length === 0) return;
      if (text === header) text += `\n${part}`;
      else if (text.endsWith("\n")) text += part;
      else text += `\n${part}`;
    };
    append(escapedBody);
    for (const line of extraLines) append(line);
    if (withFolder) append(folderLine);
    if (!text.endsWith("\n")) text += "\n";
    return text + footer;
  };

  const full = layout(escapeSkillText(combined), [], true);
  if (estimateTokens(full) <= limit) return full;

  const chars = Array.from(combined);
  const total = chars.length;
  if (total === 0) return full;

  const renderCut = (take: number, withFolder: boolean): string => {
    const escapedPrefix = escapeSkillText(chars.slice(0, take).join(""));
    const missing = total - take;
    const noun = missing === 1 ? "character" : "characters";
    const notice = `Truncated: ${missing} ${noun} missing. Read the rest in ${safeFile}.`;
    return layout(escapedPrefix, [notice], withFolder);
  };

  const bestWithin = (withFolder: boolean): number => {
    let low = 0;
    let high = total;
    let best = -1;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (estimateTokens(renderCut(mid, withFolder)) <= limit) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return best;
  };

  const withFolder = bestWithin(true);
  if (withFolder >= 0) return renderCut(withFolder, true);
  const withoutFolder = bestWithin(false);
  if (withoutFolder >= 0) return renderCut(withoutFolder, false);
  return renderCut(0, false);
}
