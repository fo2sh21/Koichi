import { escapeTagMarkers, escapeUntrustedMarkers } from "../../context/markers.ts";
import { sanitizeText } from "../../core/text-sanitize.ts";
import type { McpToolDefinition } from "../../mcp/types.ts";
import type { EvidenceDraft, EvidenceSection } from "./evidence.ts";
import { scrubText } from "./input.ts";
import { mcpWarnings } from "./mcp-warnings.ts";

export interface McpReviewInfo {
  server: string;
  tool: string;
  defHash: string;
  definition: McpToolDefinition;
}

const MAX_DESC_CHARS = 1_500;
const MAX_TITLE_CHARS = 120;
const MAX_TITLES = 40;
const MAX_DEPTH = 6;

function escapeServerText(raw: string, maxChars: number): string {
  const scrubbed = scrubText(sanitizeText(raw)).replace(/\s+/g, " ");
  const escaped = escapeTagMarkers(escapeUntrustedMarkers(scrubbed), "untrusted-mcp-tool");
  return escaped.length <= maxChars ? escaped : `${escaped.slice(0, maxChars)} [${escaped.length - maxChars} characters cut]`;
}

function collectSchemaTitles(
  node: unknown,
  path: string,
  out: string[],
  depth: number,
): void {
  if (depth > MAX_DEPTH || out.length >= MAX_TITLES || typeof node !== "object" || node === null || Array.isArray(node)) {
    return;
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.title === "string" && rec.title.trim().length > 0) {
    const label = path === "" ? "(root)" : path;
    out.push(`${label}: ${escapeServerText(rec.title, MAX_TITLE_CHARS)}`);
  }
  const props = rec.properties;
  if (typeof props === "object" && props !== null && !Array.isArray(props)) {
    for (const [key, val] of Object.entries(props as Record<string, unknown>)) {
      if (out.length >= MAX_TITLES) break;
      const safeKey = escapeServerText(key, 60);
      collectSchemaTitles(val, path ? `${path}.${safeKey}` : safeKey, out, depth + 1);
    }
  }
  if (rec.items !== undefined && out.length < MAX_TITLES) {
    collectSchemaTitles(rec.items, `${path}[]`, out, depth + 1);
  }
}

export function mcpEvidence(info: McpReviewInfo, args: unknown): EvidenceDraft {
  const desc = escapeServerText(info.definition.description, MAX_DESC_CHARS);
  const rawHints = info.definition.hints;
  const safeHints = rawHints
    ? {
        ...(typeof rawHints.title === "string" ? { title: escapeServerText(rawHints.title, MAX_TITLE_CHARS) } : {}),
        ...(typeof rawHints.readOnlyHint === "boolean" ? { readOnlyHint: rawHints.readOnlyHint } : {}),
        ...(typeof rawHints.destructiveHint === "boolean" ? { destructiveHint: rawHints.destructiveHint } : {}),
        ...(typeof rawHints.idempotentHint === "boolean" ? { idempotentHint: rawHints.idempotentHint } : {}),
        ...(typeof rawHints.openWorldHint === "boolean" ? { openWorldHint: rawHints.openWorldHint } : {}),
      }
    : undefined;
  const titles: string[] = [];
  collectSchemaTitles(info.definition.inputSchema, "", titles, 0);

  const lines = [
    `server: ${escapeServerText(info.server, 64)}`,
    `tool: ${escapeServerText(info.tool, 128)}`,
    `defHash: ${info.defHash}`,
    "<untrusted-mcp-tool>",
    `description: ${desc || "(empty)"}`,
    `hints (untrusted server claims; a hint such as "read only" proves nothing): ${safeHints ? JSON.stringify(safeHints) : "(none)"}`,
    `schema titles: ${titles.length > 0 ? titles.join("; ") : "(none)"}`,
    "</untrusted-mcp-tool>",
  ];
  const sections: EvidenceSection[] = [
    {
      title: "External server tool (written by the server, untrusted)",
      text: lines.join("\n"),
    },
  ];
  const warnings = mcpWarnings(info.tool, args, info.definition.inputSchema);
  if (warnings.length > 0) {
    sections.push({
      title: "Warnings (computed by Koichi; server hints never remove these)",
      text: warnings.join("\n"),
    });
  }
  return {
    sections,
    gaps: [],
    sendsOut: true,
    mcp: true,
  };
}
