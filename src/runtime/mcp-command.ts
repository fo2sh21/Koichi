import { loadMcpServers } from "../config/mcp.ts";
import { userConfigPath } from "../config/operator.ts";
import { parseSingleFlag, withoutFlags } from "../core/cli-flags.ts";
import { scrubSecretValuesOnlyWithFlag, scrubStringWithFlag } from "../core/scrub.ts";
import { sanitizeText } from "../core/text-sanitize.ts";
import { openAllowedTools, type AllowedTool } from "../mcp/allowed.ts";
import { openDefinitionStore } from "../mcp/definitions.ts";
import { MCP_NAME_SEPARATOR, type McpConfig, type McpRemembered, type McpToolState } from "../mcp/types.ts";
import { OutsideApprovals } from "../outside/approvals.ts";
import { itemCard, plainLine, type ItemCard } from "../outside/card.ts";
import { EXIT_CODES } from "./exec/exec.ts";

export interface McpCommandIO {
  stdout(data: string): void;
  stderr(data: string): void;
  /** True only when a person is at a terminal that can show the text and answer. */
  interactive: boolean;
  confirm(question: string): Promise<boolean>;
}

const USAGE = "usage: koichi mcp list [--project-root dir] [--state-dir dir]";

const PROCESS_IO: McpCommandIO = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  confirm: async () => false,
};

const FAILED = 1;

function sanitizeAndScrub(text: string, scrub: (value: string) => string): string {
  return sanitizeText(scrub(sanitizeText(text)));
}

/** Koichi's own text or config values: secrets scrubbed, controls and terminal escapes removed, decimals shown. */
function machineText(text: string): string {
  return plainLine(sanitizeAndScrub(text, (value) => scrubSecretValuesOnlyWithFlag(value).out));
}

function oneLine(text: string): string {
  return plainLine(sanitizeAndScrub(text, (value) => scrubSecretValuesOnlyWithFlag(value).out).replace(/\s+/g, " ").trim());
}

/** Text written by a server: secrets scrubbed, controls and terminal escapes removed, one line. */
function serverLine(text: string): string {
  return plainLine(sanitizeAndScrub(text, (value) => scrubStringWithFlag(value).out).replace(/\s+/g, " ").trim());
}

function toolStateLabel(state: McpToolState): string {
  return state.status === "on" ? "on" : state.status === "off" ? "off" : "changed";
}

function toolStateReason(state: McpToolState): string {
  if (state.status === "on") return "";
  return serverLine(state.reason ?? (state.status === "off" ? "turned off" : "not checked yet"));
}

function cardStatus(card: ItemCard): string {
  if (card.state === "approved") return "approved";
  if (card.state === "new") return "not approved";
  if (card.state === "changed") return "not approved (changed since it was approved)";
  const cannot = card.lines.find((line) => line.startsWith("Cannot start: "));
  return `not approved (${cannot ? `${cannot[0]!.toLowerCase()}${cannot.slice(1)}` : "cannot be checked in full"})`;
}

function fullToolName(server: string, tool: string): string {
  return `${server}${MCP_NAME_SEPARATOR}${tool}`;
}

function listServers(
  config: McpConfig,
  warnings: readonly string[],
  opts: { stateDir: string; projectRoot: string },
  io: McpCommandIO,
): number {
  for (const warning of warnings) io.stderr(`warning: ${oneLine(warning)}\n`);
  for (const error of config.errors) io.stderr(`error: ${oneLine(error)}\n`);
  if (config.servers.length === 0) {
    io.stdout("no MCP servers are set up here\n");
    return EXIT_CODES.SUCCESS;
  }
  const approvals = new OutsideApprovals(opts.stateDir);
  const store = openDefinitionStore(opts.stateDir);
  const allowed = openAllowedTools(opts.stateDir);
  const alwaysAllowed: readonly AllowedTool[] = allowed.list();
  const blocks: string[] = [];
  for (const entry of config.servers) {
    const item = entry.item;
    const card = itemCard(item, approvals, { projectRoot: opts.projectRoot });
    const lines = [
      `mcp server ${oneLine(item.name)}`,
      `  defined in: ${machineText(item.definedIn)} (${item.layer === "user" ? "your own settings" : "this project"})`,
      `  ${cardStatus(card)}`,
    ];
    const remembered: McpRemembered | undefined = card.hash !== undefined ? store.get(item.name, card.hash) : undefined;
    if (remembered) {
      lines.push("  tools (tool names and reasons are text from the MCP server):");
      if (remembered.tools.length === 0) lines.push("    none");
      for (const tool of remembered.tools) {
        const name = oneLine(fullToolName(item.name, tool.definition.name));
        const reason = toolStateReason(tool);
        lines.push(`    ${toolStateLabel(tool).padEnd(8)}${name}${reason.length > 0 ? `: ${reason}` : ""}`);
      }
    } else {
      lines.push("  no tools are remembered for this server yet");
    }
    const mine = alwaysAllowed.filter((entry) => entry.tool.startsWith(`${item.name}${MCP_NAME_SEPARATOR}`));
    if (mine.length === 0) {
      lines.push("  always allowed: none");
    } else {
      lines.push("  always allowed:");
      for (const entry of mine) {
        const current = remembered?.tools.find((tool) => fullToolName(item.name, tool.definition.name) === entry.tool);
        const stale = current !== undefined && current.defHash !== entry.defHash;
        lines.push(`    ${oneLine(entry.tool)}${stale ? " (for an earlier version; it will ask again)" : ""}`);
      }
    }
    blocks.push(lines.join("\n"));
  }
  io.stdout(`${blocks.join("\n\n")}\n`);
  return EXIT_CODES.SUCCESS;
}

export async function runMcpCommand(
  argv: string[],
  opts: { stateDir: string; projectRoot: string; io?: McpCommandIO },
): Promise<{ exitCode: number; output: unknown }> {
  const io = opts.io ?? PROCESS_IO;
  const failed = { exitCode: FAILED, output: undefined };
  const stateFlag = parseSingleFlag(argv, "--state-dir");
  if (!stateFlag.ok) {
    io.stderr(`error: ${oneLine(stateFlag.message)}\n`);
    return failed;
  }
  const rootFlag = parseSingleFlag(argv, "--project-root");
  if (!rootFlag.ok) {
    io.stderr(`error: ${oneLine(rootFlag.message)}\n`);
    return failed;
  }
  const words = withoutFlags(argv, ["--state-dir", "--project-root"]).filter((arg) => !arg.startsWith("--"));
  if (words.length !== 1 || words[0] !== "list") {
    io.stderr(`error: ${USAGE}\n`);
    return failed;
  }
  try {
    const warnings: string[] = [];
    const config = loadMcpServers({ userPath: userConfigPath(), projectRoot: opts.projectRoot, warnings });
    return { exitCode: listServers(config, warnings, opts, io), output: undefined };
  } catch (e) {
    io.stderr(`error: ${oneLine(e instanceof Error ? e.message : String(e))}\n`);
    return failed;
  }
}
