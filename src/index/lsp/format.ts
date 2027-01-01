import { escapeTagMarkers, escapeUntrustedMarkers } from "../../context/markers.ts";
import { scrubStringWithFlag, stripTerminalEscapes } from "../../core/scrub.ts";
import { normalizeDiagnosticFile, type NewDiagnosticsResult } from "./diff.ts";

export const DIAGNOSTIC_MESSAGE_LIMIT = 2000;
const CUT_SUFFIX = "…(cut)";

function safeText(raw: string): string {
  const scrubbed = scrubStringWithFlag(raw).out;
  const noEscapes = stripTerminalEscapes(scrubbed);
  const flat = noEscapes.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
  return escapeUntrustedMarkers(escapeTagMarkers(flat, "untrusted-diagnostics"));
}

function capMessage(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= DIAGNOSTIC_MESSAGE_LIMIT) return text;
  const suffixChars = Array.from(CUT_SUFFIX);
  return chars.slice(0, DIAGNOSTIC_MESSAGE_LIMIT - suffixChars.length).join("") + CUT_SUFFIX;
}

export function formatDiagnostics(result: NewDiagnosticsResult): string | null {
  if (result.shown.length === 0) return null;
  const total = result.shown.length + result.more;
  const lines = [
    `This edit caused ${total} new ${total === 1 ? "problem" : "problems"}:`,
    "<untrusted-diagnostics>",
  ];
  for (const d of result.shown) {
    const path = safeText(normalizeDiagnosticFile(d.file));
    const code = d.code === undefined ? "" : safeText(d.code);
    const message = capMessage(safeText(d.message));
    const head = `${path}:${d.line}:${d.column} ${d.severity}`;
    lines.push(`${code.length > 0 ? `${head} ${code}` : head} ${message}`.trimEnd());
  }
  if (result.more > 0) lines.push(`and ${result.more} more`);
  lines.push("</untrusted-diagnostics>");
  return lines.join("\n");
}
