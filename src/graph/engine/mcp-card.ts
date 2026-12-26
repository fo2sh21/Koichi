import { scrubStringWithFlag, stripTerminalEscapes } from "../../core/scrub.ts";
import { mcpWarnings } from "../../gateway/review/mcp-warnings.ts";

export const MCP_CALL_CARD_MAX_ARGS_CHARS = 2_000;

function cleanLine(raw: string): string {
  return scrubStringWithFlag(stripTerminalEscapes(raw)).out.replace(/[\x00-\x1f\x7f]/g, " ").trim();
}

export function formatMcpCallArgs(args: unknown, maxChars = MCP_CALL_CARD_MAX_ARGS_CHARS): string {
  let raw: string;
  try {
    raw = JSON.stringify(args ?? {});
  } catch {
    raw = String(args);
  }
  const clean = scrubStringWithFlag(stripTerminalEscapes(raw)).out.replace(/[\x00-\x1f\x7f]/g, " ");
  if (clean.length <= maxChars) return clean;
  const cut = clean.length - maxChars;
  return `${clean.slice(0, maxChars)} ... (${cut} characters cut)`;
}

export function buildMcpCallCard(
  server: string,
  tool: string,
  args: unknown,
  opts?: { schema?: Record<string, unknown>; extraLines?: readonly string[]; maxArgsChars?: number },
): string[] {
  const lines: string[] = [
    `Server: ${cleanLine(server)}`,
    `Tool: ${cleanLine(tool)}`,
    `Arguments: ${formatMcpCallArgs(args, opts?.maxArgsChars)}`,
  ];
  if (opts?.extraLines) {
    for (const line of opts.extraLines) lines.push(line);
  }
  lines.push(...mcpWarnings(tool, args, opts?.schema));
  return lines;
}
