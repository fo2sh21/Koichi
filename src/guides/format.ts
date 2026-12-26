import { estimateTokens } from "../context/measure.ts";
import { scrubStringWithFlag } from "../core/scrub.ts";
import { sha256Hex } from "../core/state-dir.ts";
import { plainLine } from "../outside/card.ts";
import { escapeSkillText } from "../skills/list.ts";
import type { Skill, SkillCheck } from "../skills/types.ts";

export const GUIDE_MAX_TOKENS = 5_000;
const DESCRIPTION_LIMIT = 200;

export type GuideCheckStatus = "clean" | "flagged" | "unchecked";

export function escapeGuideText(text: string): string {
  return escapeSkillText(text).replace(/<(?=\s*\/?\s*untrusted\s*-?\s*guides?\b)/gi, "&lt;");
}

function escapeAttribute(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\r\n\t]/g, " ");
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function scrubGuideText(raw: string): string {
  return scrubStringWithFlag(raw).out;
}

export function guideTextHash(scrubbedText: string): string {
  return sha256Hex(scrubbedText);
}

export function guideAsCheckSkill(name: string, description: string, scrubbedText: string, hash: string): Skill {
  return {
    name,
    layer: "user",
    dir: "",
    description,
    body: scrubbedText,
    raw: scrubbedText,
    hash,
    textOnly: true,
    manualOnly: false,
    allowedTools: [],
    requiresTools: [],
    paths: [],
  };
}

export function formatGuideList(guides: Readonly<Record<string, { readonly description: string }>>): string {
  const names = Object.keys(guides).sort();
  if (names.length === 0) return "No guides available.";
  const lines = names.map((name) => {
    const rawDesc = guides[name]!.description;
    const flat = oneLine(scrubGuideText(rawDesc));
    const chars = Array.from(flat);
    const cut = chars.length > DESCRIPTION_LIMIT ? `${chars.slice(0, DESCRIPTION_LIMIT).join("")}…(cut)` : flat;
    return `- ${escapeGuideText(name)}: ${escapeGuideText(cut)}`;
  });
  return `<untrusted-guides>\n${lines.join("\n")}\n</untrusted-guides>`;
}

function statusPrefix(check: SkillCheck | null | undefined): string {
  if (!check || check.outcome === "unchecked") {
    return "Note: this guide is unchecked for unsafe instructions.\n";
  }
  if (check.outcome === "flagged") {
    const kinds = [...new Set(check.findings.map((f) => escapeGuideText(plainLine(scrubGuideText(oneLine(f.kind))).slice(0, 60))).filter(Boolean))];
    const detail = kinds.length > 0 ? ` (${kinds.join(", ")})` : "";
    return `Warning: safety check flagged this guide${detail}. Review before following it.\n`;
  }
  return "";
}

export function formatGuideOutput(input: {
  name: string;
  scrubbedText: string;
  check?: SkillCheck | null;
  maxTokens?: number;
}): string {
  const limit = input.maxTokens === undefined ? GUIDE_MAX_TOKENS : input.maxTokens;
  if (!Number.isFinite(limit) || limit <= 0) return "";
  const prefix = statusPrefix(input.check);
  const header = `<untrusted-guide name="${escapeAttribute(input.name)}" from="user">`;
  const footer = "</untrusted-guide>";

  const layout = (escapedBody: string, extraLine?: string): string => {
    const parts = [header];
    if (escapedBody.length > 0) parts.push(escapedBody);
    if (extraLine) parts.push(extraLine);
    parts.push(footer);
    return `${prefix}${parts.join("\n")}`;
  };

  const full = layout(escapeGuideText(input.scrubbedText));
  if (estimateTokens(full) <= limit) return full;

  const chars = Array.from(input.scrubbedText);
  const total = chars.length;
  if (total === 0) return full;

  const renderCut = (take: number): string => {
    const missing = total - take;
    const noun = missing === 1 ? "character" : "characters";
    return layout(escapeGuideText(chars.slice(0, take).join("")), `Truncated: ${missing} ${noun} missing.`);
  };

  let low = 0;
  let high = total;
  let best = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (estimateTokens(renderCut(mid)) <= limit) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return renderCut(best);
}
