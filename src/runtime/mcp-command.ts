import { loadMcpServers } from "../config/mcp.ts";
import { parseSingleFlag, withoutFlags } from "../core/cli-flags.ts";
import { scrubSecretValuesOnlyWithFlag, scrubStringWithFlag, stripTerminalEscapes } from "../core/scrub.ts";
import { sanitizeText } from "../core/text-sanitize.ts";
import { openAllowedTools, type AllowedBy, type AllowedTool } from "../mcp/allowed.ts";
import { acceptMcpToolByPerson, openDefinitionStore } from "../mcp/definitions.ts";
import { mcpEntryMasker } from "../mcp/entry-text.ts";
import { hasAuthorizationHeader } from "../mcp/http-helpers.ts";
import type { CheckedFetch, KeychainStore } from "../mcp/link.ts";
import { loginState, systemKeychain } from "../mcp/login/index.ts";
import {
  MCP_NAME_SEPARATOR,
  type McpConfig,
  type McpRemembered,
  type McpServerEntry,
  type McpToolState,
} from "../mcp/types.ts";
import { mcpAddressHost, mcpLoginIdentity } from "../mcp/wiring.ts";
import { OutsideApprovals } from "../outside/approvals.ts";
import { itemCard, plainLine, type ItemCard } from "../outside/card.ts";
import type { OutsideItem } from "../outside/item.ts";
import { EXIT_CODES } from "./exec/exec.ts";
import { ttyConfirm } from "./land.ts";
import { mcpLoginCommand, mcpLogoutCommand } from "./mcp-login-command.ts";
import { openMcpSetForProject } from "./mcp-home.ts";
import { cliUserConfigPath } from "./operator-setup.ts";

export interface McpCommandIO {
  stdout(data: string): void;
  stderr(data: string): void;
  /** True only when a person is at a terminal that can show the text and answer. */
  interactive: boolean;
  confirm(question: string): Promise<boolean>;
}

const USAGE =
  "usage: koichi mcp <list | login <server> | logout <server> | allow <server__tool> | accept <server__tool> | forget <server__tool>> [--project-root dir] [--state-dir dir]";

export interface McpCommandOptions {
  stateDir: string;
  projectRoot: string;
  io?: McpCommandIO;
  keychain?: KeychainStore | null;
  fetchFor?: (item: OutsideItem) => CheckedFetch;
  openBrowser?: (url: URL) => Promise<void>;
  signal?: AbortSignal;
  now?: () => number;
}

const PROCESS_IO: McpCommandIO = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  confirm: ttyConfirm,
};

/** The person at the terminal: a human client with admin scope and no folder limit, as `koichi outside approve` connects one. */
const TERMINAL_PERSON: AllowedBy = { clientId: "koichi-mcp", name: "koichi mcp (terminal)", kind: "human", scopes: ["admin"] };

const FAILED = 1;
const MIN_NAME_MASK_CHARS = 8;

function sanitizeAndScrub(text: string, scrub: (value: string) => string): string {
  return sanitizeText(scrub(sanitizeText(stripTerminalEscapes(text))));
}

/** Koichi's own text or config values: secrets scrubbed, controls and terminal escapes removed, decimals shown. */
function machineText(text: string): string {
  return plainLine(sanitizeAndScrub(text, (value) => scrubSecretValuesOnlyWithFlag(value).out));
}

function oneLine(text: string, mask?: (value: string) => string): string {
  const prepared = mask ? mask(text) : text;
  return plainLine(sanitizeAndScrub(prepared, (value) => scrubSecretValuesOnlyWithFlag(value).out).replace(/\s+/g, " ").trim());
}

/** Text written by a server: secrets scrubbed, controls and terminal escapes removed, one line. */
function serverLine(text: string, mask?: (value: string) => string): string {
  const prepared = mask ? mask(text) : text;
  return plainLine(sanitizeAndScrub(prepared, (value) => scrubStringWithFlag(value).out).replace(/\s+/g, " ").trim());
}

function serverLines(text: string, mask?: (value: string) => string): string[] {
  const prepared = mask ? mask(text) : text;
  const clean = sanitizeAndScrub(prepared, (value) => scrubStringWithFlag(value).out).replace(/\r\n?/g, "\n");
  return clean.split("\n").map((line) => `  ${plainLine(line.replace(/\t/g, "  "))}`);
}

function schemaText(schema: Record<string, unknown>): string {
  try {
    return JSON.stringify(schema, null, 2) ?? "{}";
  } catch {
    return "{}";
  }
}

function toolStateLabel(state: McpToolState): string {
  return state.status === "on" ? "on" : state.status === "off" ? "off" : "changed";
}

function toolStateReason(state: McpToolState, mask?: (value: string) => string): string {
  if (state.status === "on") return "";
  return serverLine(state.reason ?? (state.status === "off" ? "turned off" : "not checked yet"), mask);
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

async function loginStatusLabel(
  entry: McpServerEntry,
  opts: McpCommandOptions,
): Promise<string> {
  const keychain = opts.keychain === undefined ? systemKeychain() : opts.keychain;
  if (!keychain) return "needs login";
  try {
    const state = await loginState({
      identity: mcpLoginIdentity(entry),
      keychain,
      ...(opts.now ? { now: opts.now } : {}),
    });
    return state === "in" ? "logged in" : state === "expired" ? "login expired" : "needs login";
  } catch {
    return "needs login";
  }
}

async function listServers(
  config: McpConfig,
  warnings: readonly string[],
  opts: McpCommandOptions,
  io: McpCommandIO,
): Promise<number> {
  for (const warning of warnings) io.stderr(`warning: ${oneLine(warning)}\n`);
  for (const error of config.errors) io.stderr(`error: ${oneLine(error)}\n`);
  if (config.servers.length === 0) {
    io.stdout("no MCP servers are set up here\n");
    return EXIT_CODES.SUCCESS;
  }
  const service = openMcpSetForProject({
    stateDir: opts.stateDir,
    projectRoot: opts.projectRoot,
    userPath: cliUserConfigPath(opts.stateDir),
    warnings: [],
    ...(opts.keychain !== undefined ? { keychain: opts.keychain } : {}),
    ...(opts.fetchFor !== undefined ? { fetchFor: opts.fetchFor } : {}),
  });
  if (service) {
    try {
      service.shownInFull();
      for (const warning of service.warnings()) io.stderr(`warning: ${oneLine(warning)}\n`);
    } finally {
      await service.close();
    }
  }
  const approvals = new OutsideApprovals(opts.stateDir);
  const store = openDefinitionStore(opts.stateDir);
  const allowed = openAllowedTools(opts.stateDir);
  const alwaysAllowed: readonly AllowedTool[] = allowed.list();
  const blocks: string[] = [];
  for (const entry of config.servers) {
    const item = entry.item;
    const card = itemCard(item, approvals, { projectRoot: opts.projectRoot });
    const hiddenOwn = item.layer !== "user" && card.state !== "approved";
    const mask = hiddenOwn ? mcpEntryMasker(entry) : undefined;
    const nameMask = hiddenOwn ? mcpEntryMasker(entry, process.env, MIN_NAME_MASK_CHARS) : undefined;
    const lines = [
      `mcp server ${oneLine(item.name)}`,
      `  defined in: ${machineText(item.definedIn)} (${item.layer === "user" ? "your own settings" : "this project"})`,
      `  ${cardStatus(card)}`,
    ];
    const host = mcpAddressHost(item);
    if (host !== undefined) {
      lines.push(`  host: ${machineText(host)}`);
      if (!hasAuthorizationHeader(item)) lines.push(`  login: ${await loginStatusLabel(entry, opts)}`);
    }
    const remembered: McpRemembered | undefined = card.hash !== undefined ? store.get(item.name, card.hash) : undefined;
    if (remembered) {
      lines.push("  tools (tool names and reasons are text from the MCP server):");
      if (remembered.tools.length === 0) lines.push("    none");
      for (const tool of remembered.tools) {
        const name = oneLine(fullToolName(item.name, tool.definition.name), nameMask);
        const reason = toolStateReason(tool, mask);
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
        lines.push(`    ${oneLine(entry.tool, nameMask)}${stale ? " (for an earlier version; it will ask again)" : ""}`);
      }
    }
    blocks.push(lines.join("\n"));
  }
  io.stdout(`${blocks.join("\n\n")}\n`);
  return EXIT_CODES.SUCCESS;
}

type ResolvedTool =
  | { ok: true; entry: McpServerEntry; itemHash: string; remembered: McpRemembered; tool: McpToolState; fullName: string }
  | { ok: false; message: string };

function splitToolName(full: string): { server: string; tool: string } | null {
  const at = full.indexOf(MCP_NAME_SEPARATOR);
  if (at <= 0 || at + MCP_NAME_SEPARATOR.length >= full.length) return null;
  return { server: full.slice(0, at), tool: full.slice(at + MCP_NAME_SEPARATOR.length) };
}

function resolveTool(
  config: McpConfig,
  stateDir: string,
  projectRoot: string,
  full: string,
): ResolvedTool {
  const split = splitToolName(full);
  if (!split) return { ok: false, message: `"${oneLine(full)}" is not a server tool name; use <server>${MCP_NAME_SEPARATOR}<tool>` };
  const entry = config.servers.find((server) => server.item.name === split.server);
  if (!entry) return { ok: false, message: `no MCP server named "${oneLine(split.server)}" is set up here` };
  const serverName = oneLine(entry.item.name);
  const card = itemCard(entry.item, new OutsideApprovals(stateDir), { projectRoot });
  if (card.state !== "approved" || card.hash === undefined) {
    if (card.state === "broken") {
      const cannot = card.lines.find((line) => line.startsWith("Cannot start: "));
      const why = cannot ? `${cannot[0]!.toLowerCase()}${cannot.slice(1)}` : "cannot be checked in full";
      return { ok: false, message: `MCP server "${serverName}" ${why}` };
    }
    const why = card.state === "changed" ? "is not approved for its current settings" : "is not approved";
    return { ok: false, message: `MCP server "${serverName}" ${why}; run "koichi outside approve mcp-server ${entry.item.name}" first` };
  }
  const remembered = openDefinitionStore(stateDir).get(entry.item.name, card.hash);
  if (!remembered) {
    return { ok: false, message: `no tools are remembered for MCP server "${serverName}" yet; run Koichi with it once, then try again` };
  }
  const tool = remembered.tools.find((candidate) => candidate.definition.name === split.tool);
  if (!tool) return { ok: false, message: `MCP server "${serverName}" has no tool named "${oneLine(split.tool)}"` };
  return { ok: true, entry, itemHash: card.hash, remembered, tool, fullName: fullToolName(entry.item.name, tool.definition.name) };
}

function printToolText(io: McpCommandIO, resolved: { entry: McpServerEntry; tool: McpToolState; fullName: string }): void {
  const label = oneLine(resolved.fullName);
  io.stdout(`tool ${label} from MCP server ${oneLine(resolved.entry.item.name)}\n`);
  const reason = toolStateReason(resolved.tool);
  const state = toolStateLabel(resolved.tool);
  const tool = resolved.tool;
  io.stdout(`  state: ${state}${reason.length > 0 ? `: ${reason}` : ""}\n`);
  io.stdout("The description and schema below are text from the MCP server, not from Koichi.\n");
  if (serverLine(tool.definition.description).length === 0) {
    io.stdout("description (text from the server):\n  (none)\n");
  } else {
    io.stdout("description (text from the server):\n");
    for (const line of serverLines(tool.definition.description)) io.stdout(`${line}\n`);
  }
  io.stdout("schema (text from the server):\n");
  for (const line of serverLines(schemaText(tool.definition.inputSchema))) io.stdout(`${line}\n`);
}

async function allowTool(
  config: McpConfig,
  opts: { stateDir: string; projectRoot: string },
  full: string,
  io: McpCommandIO,
): Promise<number> {
  if (!io.interactive) {
    io.stderr("error: allow needs a person at an interactive terminal\n");
    return FAILED;
  }
  const resolved = resolveTool(config, opts.stateDir, opts.projectRoot, full);
  if (!resolved.ok) {
    io.stderr(`error: ${resolved.message}\n`);
    return FAILED;
  }
  const allowed = openAllowedTools(opts.stateDir);
  if (allowed.list().some((entry) => entry.tool === resolved.fullName && entry.defHash === resolved.tool.defHash)) {
    io.stdout(`${oneLine(resolved.fullName)} is already always allowed\n`);
    return EXIT_CODES.SUCCESS;
  }
  printToolText(io, resolved);
  const label = oneLine(resolved.fullName);
  if (!(await io.confirm(`Always allow ${label}? It will run without asking again in any folder.`))) {
    io.stderr("error: not allowed; a person must answer y at a terminal\n");
    return FAILED;
  }
  const store = openDefinitionStore(opts.stateDir);
  const fresh = store.get(resolved.entry.item.name, resolved.itemHash);
  const freshTool = fresh?.tools.find((candidate) => candidate.definition.name === resolved.tool.definition.name);
  if (!freshTool || freshTool.defHash !== resolved.tool.defHash) {
    io.stderr(`error: the definition of ${label} changed while you were reading it; look at it again\n`);
    return FAILED;
  }
  if (!acceptMcpToolByPerson(store, resolved.entry.item.name, resolved.itemHash, resolved.tool.definition.name, resolved.tool.defHash)) {
    io.stderr(`error: the definition of ${label} changed while you were reading it; look at it again\n`);
    return FAILED;
  }
  allowed.allow({ tool: resolved.fullName, defHash: resolved.tool.defHash, by: TERMINAL_PERSON });
  io.stdout(`always allowed ${label}; it will not ask again until that definition changes\n`);
  return EXIT_CODES.SUCCESS;
}

async function acceptTool(
  config: McpConfig,
  opts: { stateDir: string; projectRoot: string },
  full: string,
  io: McpCommandIO,
): Promise<number> {
  if (!io.interactive) {
    io.stderr("error: accept needs a person at an interactive terminal\n");
    return FAILED;
  }
  const resolved = resolveTool(config, opts.stateDir, opts.projectRoot, full);
  if (!resolved.ok) {
    io.stderr(`error: ${resolved.message}\n`);
    return FAILED;
  }
  const label = oneLine(resolved.fullName);
  if (resolved.tool.status === "on") {
    io.stdout(`${label} is already on\n`);
    return EXIT_CODES.SUCCESS;
  }
  printToolText(io, resolved);
  if (!(await io.confirm(`Turn ${label} on? It will still ask before each call.`))) {
    io.stderr("error: not accepted; a person must answer y at a terminal\n");
    return FAILED;
  }
  const written = acceptMcpToolByPerson(
    openDefinitionStore(opts.stateDir),
    resolved.entry.item.name,
    resolved.itemHash,
    resolved.tool.definition.name,
    resolved.tool.defHash,
  );
  if (!written) {
    io.stderr(`error: the definition of ${label} changed while you were reading it; look at it again\n`);
    return FAILED;
  }
  io.stdout(`accepted ${label}; it is on and will still ask before each call\n`);
  return EXIT_CODES.SUCCESS;
}

function forgetTool(stateDir: string, full: string, io: McpCommandIO): number {
  if (!splitToolName(full)) {
    io.stderr(`error: "${oneLine(full)}" is not a server tool name; use <server>${MCP_NAME_SEPARATOR}<tool>\n`);
    return FAILED;
  }
  if (!openAllowedTools(stateDir).forget(full)) {
    io.stderr(`error: ${oneLine(full)} was not always allowed\n`);
    return FAILED;
  }
  io.stdout(`forgot ${oneLine(full)}; it will ask before each call again\n`);
  return EXIT_CODES.SUCCESS;
}

export async function runMcpCommand(
  argv: string[],
  opts: McpCommandOptions,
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
  const restArgs = withoutFlags(argv, ["--state-dir", "--project-root"]);
  const unknownOption = restArgs.find((arg) => arg.startsWith("-"));
  if (unknownOption !== undefined) {
    io.stderr(`error: unknown option ${oneLine(unknownOption)}; ${USAGE}\n`);
    return failed;
  }
  const words = restArgs.filter((arg) => !arg.startsWith("--"));
  const [sub, ...rest] = words;
  const known = sub === "list" || sub === "login" || sub === "logout" || sub === "allow" || sub === "accept" || sub === "forget";
  if (!known || rest.length !== (sub === "list" ? 0 : 1)) {
    io.stderr(`error: ${USAGE}\n`);
    return failed;
  }
  try {
    const warnings: string[] = [];
    const disabled: McpServerEntry[] = [];
    const config = loadMcpServers({
      userPath: cliUserConfigPath(opts.stateDir),
      projectRoot: opts.projectRoot,
      stateDir: opts.stateDir,
      warnings,
      disabledOut: disabled,
    });
    if (sub === "list") {
      return { exitCode: await listServers(config, warnings, opts, io), output: undefined };
    }
    const word = rest[0]!;
    if (sub === "login" || sub === "logout") {
      const loginOpts = {
        stateDir: opts.stateDir,
        projectRoot: opts.projectRoot,
        io,
        disabled,
        ...(opts.keychain !== undefined ? { keychain: opts.keychain } : {}),
        ...(opts.fetchFor !== undefined ? { fetchFor: opts.fetchFor } : {}),
        ...(opts.openBrowser !== undefined ? { open: opts.openBrowser } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
      };
      const exitCode = sub === "login"
        ? await mcpLoginCommand(word, config, loginOpts)
        : await mcpLogoutCommand(word, config, loginOpts);
      return { exitCode, output: undefined };
    }
    if (sub === "allow") return { exitCode: await allowTool(config, opts, word, io), output: undefined };
    if (sub === "accept") return { exitCode: await acceptTool(config, opts, word, io), output: undefined };
    return { exitCode: forgetTool(opts.stateDir, word, io), output: undefined };
  } catch (e) {
    io.stderr(`error: ${oneLine(e instanceof Error ? e.message : String(e))}\n`);
    return failed;
  }
}
