import { mcpWarnings } from "../../gateway/review/mcp-warnings.ts";
import { cleanServerText } from "../../mcp/server-tool.ts";

export const MCP_CALL_CARD_MAX_ARGS_CHARS = 2_000;

function cleanLine(raw: string): string {
  return cleanServerText(raw, { oneLine: true });
}

export function formatMcpCallArgs(args: unknown, maxChars = MCP_CALL_CARD_MAX_ARGS_CHARS): string {
  let raw: string;
  try {
    raw = JSON.stringify(args ?? {}) ?? String(args);
  } catch {
    raw = String(args);
  }
  const clean = cleanServerText(raw, { showHidden: true });
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  const cut = chars.length - maxChars;
  return `${chars.slice(0, maxChars).join("")} ... (${cut} characters cut)`;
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
