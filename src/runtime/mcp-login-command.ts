import { isMcpEntryApproved } from "../config/mcp.ts";
import { scrubStringWithFlag } from "../core/scrub.ts";
import { sanitizeText } from "../core/text-sanitize.ts";
import { hasAuthorizationHeader } from "../mcp/http-helpers.ts";
import type { CheckedFetch, KeychainStore } from "../mcp/link.ts";
import {
  NO_KEYCHAIN_MESSAGE,
  loginState,
  loginToServer,
  logoutOfServer,
  openInBrowser,
  systemKeychain,
} from "../mcp/login/index.ts";
import { scrubErrorMessage } from "../mcp/login/urls.ts";
import { mcpFetchFor, mcpLoginIdentity } from "../mcp/wiring.ts";
import type { McpConfig, McpServerEntry } from "../mcp/types.ts";
import { plainLine } from "../outside/card.ts";
import type { OutsideItem } from "../outside/item.ts";
import { EXIT_CODES } from "./exec/exec.ts";

export interface McpLoginIO {
  stdout(data: string): void;
  stderr(data: string): void;
  interactive: boolean;
  confirm(question: string): Promise<boolean>;
}

export interface McpLoginCommandOptions {
  stateDir: string;
  projectRoot: string;
  io: McpLoginIO;
  disabled?: readonly McpServerEntry[];
  keychain?: KeychainStore | null;
  fetchFor?: (item: OutsideItem) => CheckedFetch;
  open?: (url: URL) => Promise<void>;
  signal?: AbortSignal;
  now?: () => number;
}

export interface McpServerTarget {
  entry: McpServerEntry;
  disabled: boolean;
}

export function mcpServerTarget(
  config: McpConfig,
  disabled: readonly McpServerEntry[],
  name: string,
): McpServerTarget | undefined {
  const enabled = config.servers.find((entry) => entry.item.name === name);
  if (enabled) return { entry: enabled, disabled: false };
  const off = disabled.find((entry) => entry.item.name === name);
  return off ? { entry: off, disabled: true } : undefined;
}

export function cleanMcpLine(text: string): string {
  const scrubbed = scrubStringWithFlag(text).out;
  return plainLine(sanitizeText(scrubbed).replace(/\s+/g, " ").trim());
}

function resolveKeychain(opts: McpLoginCommandOptions): KeychainStore | null {
  return opts.keychain === undefined ? systemKeychain() : opts.keychain;
}

export async function mcpLoginStatusLabel(
  entry: McpServerEntry,
  opts: { keychain?: KeychainStore | null; now?: () => number; stateDir?: string } = {},
): Promise<string> {
  const keychain = opts.keychain === undefined ? systemKeychain() : opts.keychain;
  if (!keychain) return "needs login";
  try {
    const state = await loginState({
      identity: mcpLoginIdentity(entry),
      keychain,
      ...(opts.stateDir !== undefined ? { stateDir: opts.stateDir } : {}),
      ...(opts.now ? { now: opts.now } : {}),
    });
    return state === "in" ? "logged in" : state === "expired" ? "login expired" : "needs login";
  } catch {
    return "needs login";
  }
}

function fail(io: McpLoginIO, message: string): number {
  io.stderr(`error: ${cleanMcpLine(message)}\n`);
  return EXIT_CODES.FAILED;
}

function serverTargetError(
  name: string,
  target: McpServerTarget | undefined,
  io: McpLoginIO,
  action: "login" | "logout",
): number {
  const clean = cleanMcpLine(name);
  if (!target) return fail(io, `no MCP server named "${clean}" is set up here`);
  if (action === "login" && target.disabled) {
    return fail(io, `MCP server "${clean}" is disabled; enable it before logging in`);
  }
  if (target.entry.item.run.type !== "http") {
    return fail(
      io,
      action === "login"
        ? `MCP server "${clean}" is not a web server and does not log in`
        : `MCP server "${clean}" is not a web server and has no login`,
    );
  }
  return 0;
}

export async function mcpLoginCommand(
  name: string,
  config: McpConfig,
  opts: McpLoginCommandOptions,
): Promise<number> {
  const { io } = opts;
  if (!io.interactive) return fail(io, "login needs a person at an interactive terminal");
  const target = mcpServerTarget(config, opts.disabled ?? [], name);
  const targetError = serverTargetError(name, target, io, "login");
  if (targetError !== 0) return targetError;
  const { item } = target!.entry;
  if (item.run.type !== "http") return EXIT_CODES.FAILED;
  const cleanName = cleanMcpLine(item.name);
  if (hasAuthorizationHeader(item)) {
    return fail(io, `MCP server "${cleanName}" already sends its own Authorization header, so it does not use a Koichi login`);
  }
  if (!isMcpEntryApproved(target!.entry, opts.stateDir, opts.projectRoot)) {
    return fail(io, `MCP server "${cleanName}" is not approved; run "koichi outside approve mcp-server ${cleanName}" first`);
  }
  const keychain = resolveKeychain(opts);
  if (!keychain) return fail(io, NO_KEYCHAIN_MESSAGE);

  const serverUrl = new URL(item.run.url);
  const serverHost = cleanMcpLine(serverUrl.host);
  const controller = new AbortController();
  const abort = (): void => controller.abort(new Error("Login was cancelled."));
  const onAbort = (): void => abort();
  if (opts.signal) {
    if (opts.signal.aborted) abort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  } else {
    process.once("SIGINT", onAbort);
    process.once("SIGTERM", onAbort);
  }
  const fetchFor = opts.fetchFor ?? mcpFetchFor;
  const open = opts.open ?? ((url: URL) => openInBrowser(url, { projectRoot: target!.entry.item.projectRoot ?? opts.projectRoot }));
  try {
    await loginToServer({
      identity: mcpLoginIdentity(target!.entry),
      fetch: fetchFor(item),
      keychain,
      stateDir: opts.stateDir,
      signal: controller.signal,
      ...(opts.now ? { now: opts.now } : {}),
      confirm: async (pageHost, _address, hosts) => {
        io.stdout(`Server host: ${serverHost}\n`);
        io.stdout(`Login page host: ${cleanMcpLine(pageHost)}\n`);
        const otherHosts = hosts.filter((item) => item !== pageHost).map(cleanMcpLine);
        if (otherHosts.length > 0) {
          io.stdout(`This login is also sent to: ${otherHosts.join(", ")}\n`);
        }
        return io.confirm("Open the login page in your browser?");
      },
      open,
      say: (message) => {
        io.stderr("warning: could not open a web browser\n");
        io.stdout(`${message}\n`);
      },
    });
    io.stdout(`Logged in to MCP server "${cleanName}"\n`);
    return EXIT_CODES.SUCCESS;
  } catch (err) {
    return fail(io, scrubErrorMessage(err, `Could not log in to "${item.name}".`));
  } finally {
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
    else {
      process.off("SIGINT", onAbort);
      process.off("SIGTERM", onAbort);
    }
  }
}

export async function mcpLogoutCommand(
  name: string,
  config: McpConfig,
  opts: McpLoginCommandOptions,
): Promise<number> {
  const { io } = opts;
  const target = mcpServerTarget(config, opts.disabled ?? [], name);
  const targetError = serverTargetError(name, target, io, "logout");
  if (targetError !== 0) return targetError;
  const { item } = target!.entry;
  if (item.run.type !== "http") return EXIT_CODES.FAILED;
  const keychain = resolveKeychain(opts);
  if (!keychain) return fail(io, NO_KEYCHAIN_MESSAGE);
  const fetchFor = opts.fetchFor ?? mcpFetchFor;
  try {
    const identity = mcpLoginIdentity(target!.entry);
    let unconfirmed: string | undefined;
    const removed = await logoutOfServer({
      identity,
      fetch: fetchFor(item),
      keychain,
      stateDir: opts.stateDir,
      say: (message) => {
        unconfirmed = message;
      },
    });
    const cleanName = cleanMcpLine(item.name);
    io.stdout(
      removed === 0
        ? `MCP server "${cleanName}" had no login\n`
        : removed === 1
          ? `MCP server "${cleanName}" had a login; it was removed\n`
          : `MCP server "${cleanName}" had ${removed} logins; they were removed\n`,
    );
    if (unconfirmed !== undefined) io.stdout(`${cleanMcpLine(unconfirmed)}\n`);
    return EXIT_CODES.SUCCESS;
  } catch (err) {
    return fail(io, scrubErrorMessage(err, `Could not log out of "${item.name}".`));
  }
}
