import { escapeTagMarkers, escapeUntrustedMarkers } from "../../context/markers.ts";
import { scrubStringWithFlag } from "../../core/scrub.ts";
import { sanitizeText } from "../../core/text-sanitize.ts";
import { normalizeDiagnosticFile, type NewDiagnosticsResult } from "./diff.ts";

export const DIAGNOSTIC_MESSAGE_LIMIT = 2000;
export const DIAGNOSTIC_CODE_LIMIT = 120;
export const DIAGNOSTIC_FILE_LIMIT = 400;
const CUT_SUFFIX = "…(cut)";

function safeText(raw: string): string {
  const clean = sanitizeText(raw).replace(/\s+/g, " ").trim();
  const scrubbed = scrubStringWithFlag(clean).out;
  return escapeUntrustedMarkers(escapeTagMarkers(scrubbed, "untrusted-diagnostics"));
}

function capStart(text: string, limit: number): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const suffixChars = Array.from(CUT_SUFFIX);
  return chars.slice(0, limit - suffixChars.length).join("") + CUT_SUFFIX;
}

function capEnd(text: string, limit: number): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const suffixChars = Array.from(CUT_SUFFIX);
  return CUT_SUFFIX + chars.slice(chars.length - (limit - suffixChars.length)).join("");
}

export function formatDiagnostics(result: NewDiagnosticsResult): string | null {
  if (result.shown.length === 0) return null;
  const total = result.shown.length + result.more;
  const lines = [
    `This edit caused ${total} new ${total === 1 ? "problem" : "problems"}:`,
    "<untrusted-diagnostics>",
  ];
  for (const d of result.shown) {
    const path = capEnd(safeText(normalizeDiagnosticFile(d.file)), DIAGNOSTIC_FILE_LIMIT);
    const code = d.code === undefined ? "" : capStart(safeText(d.code), DIAGNOSTIC_CODE_LIMIT);
    const message = capStart(safeText(d.message), DIAGNOSTIC_MESSAGE_LIMIT);
    const head = `${path}:${d.line}:${d.column} ${d.severity}`;
    lines.push(`${code.length > 0 ? `${head} ${code}` : head} ${message}`.trimEnd());
  }
  if (result.more > 0) lines.push(`and ${result.more} more`);
  lines.push("</untrusted-diagnostics>");
  return lines.join("\n");
}
