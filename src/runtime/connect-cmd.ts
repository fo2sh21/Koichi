import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ClientInfo, DaemonClient } from "../client/types.ts";
import { parseSingleFlag, withoutFlags } from "../core/cli-flags.ts";
import { insideReason } from "../core/inside.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import { serializeCredential, type Credential } from "../daemon/auth/credential.ts";
import { fingerprint, generateKeyPair } from "../daemon/auth/handshake.ts";
import { defaultKeyBackend, type KeyBackend } from "../daemon/auth/key-store.ts";
import { programKeyName } from "../daemon/auth/program-credential.ts";
import type { Scope as ScopeType } from "../protocol/common.ts";
import { Scope } from "../protocol/common.ts";
import { isCompiled } from "./compiled.ts";
import { connectDaemon } from "./daemon-connect.ts";
import { EXIT_CODES } from "./exec/exec.ts";
import { ttyConfirm } from "./land.ts";
import { KOICHI_VERSION } from "./version.ts";

export interface ConnectIO {
  stdout(data: string): void;
  stderr(data: string): void;
}

export interface ConnectOptions {
  stateDir?: string;
  io?: ConnectIO;
  isTTY?: boolean;
  confirm?: (question: string) => Promise<boolean>;
  keyBackend?: KeyBackend;
}

export interface DisconnectOptions {
  stateDir?: string;
  io?: ConnectIO;
  keyBackend?: KeyBackend;
}

interface ClientRecordView {
  clientId: string;
  name: string;
  kind: string;
  scopes: string[];
  projects: string[];
  actsAsUser?: true;
  maxRuns?: number;
}

const CONNECT_USAGE = "usage: koichi connect <name> [--projects a,b] [--scopes a,b] [--max-runs N] [--state-dir DIR]";
const DISCONNECT_USAGE = "usage: koichi disconnect <name> [--state-dir DIR]";
const ALL_SCOPES: ScopeType[] = ["read", "operate", "approve", "admin"];
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const CLI_PATH = fileURLToPath(new URL("./cli.ts", import.meta.url));
const CONNECT_INFO: ClientInfo = { name: "koichi-connect", version: KOICHI_VERSION, kind: "human" };

const PROCESS_IO: ConnectIO = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
};

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface ParsedConnect {
  name: string;
  stateDirFlag: string | undefined;
  scopes: ScopeType[];
  scopesGiven: boolean;
  projects: string[] | undefined;
  maxRuns: number | undefined;
}

function parseScopes(raw: string): ScopeType[] | null {
  const out: ScopeType[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const parsed = Scope.safeParse(trimmed);
    if (!parsed.success) return null;
    if (!out.includes(parsed.data)) out.push(parsed.data);
  }
  return out.length > 0 ? out : null;
}

function parseConnect(argv: string[]): { ok: true; value: ParsedConnect } | { ok: false; message: string } {
  const flagNames = ["--state-dir", "--projects", "--scopes", "--max-runs"];
  const values: Record<string, string | undefined> = {};
  for (const flag of flagNames) {
    const parsed = parseSingleFlag(argv, flag);
    if (!parsed.ok) return { ok: false, message: `${parsed.message}\n${CONNECT_USAGE}` };
    values[flag] = parsed.value;
  }
  const rest = withoutFlags(argv, flagNames);
  if (rest.length !== 1 || rest[0]!.startsWith("--")) return { ok: false, message: CONNECT_USAGE };
  const name = rest[0]!;
  if (!NAME_RE.test(name)) {
    return { ok: false, message: `invalid name "${name}": use 1 to 64 letters, digits, dots, dashes or underscores` };
  }
  let scopes = [...ALL_SCOPES];
  const scopesGiven = values["--scopes"] !== undefined;
  if (values["--scopes"] !== undefined) {
    const parsed = parseScopes(values["--scopes"]!);
    if (parsed === null) {
      return { ok: false, message: `invalid --scopes value; expected a comma list of read, operate, approve, admin` };
    }
    scopes = parsed;
  }
  let projects: string[] | undefined;
  if (values["--projects"] !== undefined) {
    const parts = values["--projects"]!
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parts.length === 0) return { ok: false, message: `--projects needs one or more folders\n${CONNECT_USAGE}` };
    projects = parts.map((p) => resolve(p));
    for (const folder of projects) {
      let isFolder = false;
      try {
        isFolder = statSync(folder).isDirectory();
      } catch {
        isFolder = false;
      }
      if (!isFolder) return { ok: false, message: `--projects path is not an existing folder: ${folder}` };
    }
  }
  let maxRuns: number | undefined;
  const maxRaw = values["--max-runs"];
  if (maxRaw !== undefined) {
    const n = Number(maxRaw);
    if (!/^\d+$/.test(maxRaw) || !Number.isInteger(n) || n < 1) {
      return { ok: false, message: `invalid --max-runs ${maxRaw}: expected a whole number of 1 or more` };
    }
    maxRuns = n;
  }
  return {
    ok: true,
    value: {
      name,
      stateDirFlag: values["--state-dir"],
      scopes,
      scopesGiven,
      projects,
      maxRuns,
    },
  };
}

function parseDisconnect(argv: string[]): { ok: true; name: string; stateDirFlag: string | undefined } | { ok: false; message: string } {
  const state = parseSingleFlag(argv, "--state-dir");
  if (!state.ok) return { ok: false, message: `${state.message}\n${DISCONNECT_USAGE}` };
  const rest = withoutFlags(argv, ["--state-dir"]);
  if (rest.length !== 1 || rest[0]!.startsWith("--")) return { ok: false, message: DISCONNECT_USAGE };
  return { ok: true, name: rest[0]!, stateDirFlag: state.value };
}

function storedNames(stateDir: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(resolve(stateDir, "clients.json"), "utf8")) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((r) => (typeof r === "object" && r !== null ? (r as { name?: unknown }).name : undefined))
      .filter((n): n is string => typeof n === "string");
  } catch {
    return [];
  }
}

function connectQuestion(parsed: ParsedConnect): string {
  const lines = [
    `${parsed.name} will be able to do everything you can do in Koichi: start runs in any mode, answer every question for you, approve outside programs and change settings.`,
  ];
  const limits: string[] = [];
  if (parsed.scopesGiven) limits.push(`scopes: ${parsed.scopes.join(", ")}`);
  if (parsed.projects !== undefined) limits.push(`projects: ${parsed.projects.join(", ")}`);
  if (parsed.maxRuns !== undefined) limits.push(`at most ${parsed.maxRuns} run${parsed.maxRuns === 1 ? "" : "s"} at once`);
  if (limits.length > 0) lines.push(`Limits: ${limits.join("; ")}.`);
  lines.push("Answering no changes nothing.");
  lines.push(`Connect ${parsed.name}?`);
  return lines.join("\n");
}

function programCommand(name: string, stateDirArg: string | undefined): { command: string; args: string[] } {
  const args = ["mcp-serve", "--program", name, ...(stateDirArg !== undefined ? ["--state-dir", stateDirArg] : [])];
  if (isCompiled()) return { command: "koichi", args };
  return { command: process.execPath, args: [CLI_PATH, ...args] };
}

async function withUserClient<T>(
  stateDir: string | undefined,
  io: ConnectIO,
  fn: (client: DaemonClient) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
  let client: DaemonClient | null = null;
  try {
    client = await connectDaemon(stateDir, false, undefined, () => {}, CONNECT_INFO);
    return { ok: true, value: await fn(client) };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  } finally {
    await client?.close().catch(() => undefined);
  }
}

function isDuplicateNameError(message: string): boolean {
  return /duplicate client name/i.test(message);
}

export async function runConnectCommand(argv: string[], opts: ConnectOptions = {}): Promise<{ exitCode: number; output: unknown }> {
  const io = opts.io ?? PROCESS_IO;
  const fail = (message: string): { exitCode: number; output: unknown } => {
    io.stderr(`error: ${message}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  };
  const parsed = parseConnect(argv);
  if (!parsed.ok) return fail(parsed.message);
  const args = parsed.value;
  const stateDir = args.stateDirFlag ?? opts.stateDir ?? defaultStateDir();
  const inside = insideReason(stateDir);
  if (inside !== null) return fail(inside);
  const isTTY = opts.isTTY ?? process.stdin.isTTY === true;
  if (!isTTY) return fail("connect needs a terminal: it asks you to confirm at the prompt");
  if (storedNames(stateDir).includes(args.name)) {
    return fail(`a client named "${args.name}" already exists; run "koichi disconnect ${args.name}" to remove it`);
  }
  const confirm = opts.confirm ?? ttyConfirm;
  if (!(await confirm(connectQuestion(args)))) {
    return fail("not connected; nothing changed");
  }
  const keys = generateKeyPair();
  const result = await withUserClient(stateDir, io, async (client) => {
    let added: { client: ClientRecordView };
    try {
      added = await client.request<{ client: ClientRecordView }>("clients.add", {
        name: args.name,
        kind: "agent",
        scopes: args.scopes,
        ...(args.projects !== undefined ? { projects: args.projects } : {}),
        ...(args.maxRuns !== undefined ? { maxRuns: args.maxRuns } : {}),
        publicKey: keys.publicKey,
        actsAsUser: true,
      });
    } catch (e) {
      const message = errorMessage(e);
      if (isDuplicateNameError(message)) {
        throw new Error(`a client named "${args.name}" already exists; run "koichi disconnect ${args.name}" to remove it`);
      }
      throw e;
    }
    const host = client.hello["host"] as { daemonId?: unknown; publicKey?: unknown } | undefined;
    if (!host || typeof host.daemonId !== "string" || typeof host.publicKey !== "string") {
      await client.request("clients.revoke", { client: added.client.clientId }).catch(() => undefined);
      throw new Error("daemon host identity is missing or invalid; the client was revoked");
    }
    const credential: Credential = {
      daemonId: host.daemonId,
      clientId: added.client.clientId,
      privateKey: keys.privateKey,
      hostFingerprint: fingerprint(host.publicKey),
    };
    const keyName = programKeyName(added.client.clientId);
    let backend: KeyBackend | null = null;
    try {
      backend = opts.keyBackend ?? (await defaultKeyBackend());
      await backend.set(keyName, serializeCredential(credential));
    } catch (e) {
      await backend?.delete(keyName).catch(() => undefined);
      await client.request("clients.revoke", { client: added.client.clientId }).catch(() => undefined);
      throw new Error(`could not store the program key; the client was revoked: ${errorMessage(e)}`);
    }
    return added.client;
  });
  if (!result.ok) return fail(result.error);
  const client = result.value;
  io.stdout(`connected program ${client.name} (${client.clientId})\n`);
  const stateDirArg = args.stateDirFlag !== undefined ? resolve(stateDir) : undefined;
  const command = programCommand(client.name, stateDirArg);
  io.stdout(`Add Koichi to ${client.name} as an MCP server:\n`);
  io.stdout(`  command: ${command.command}\n`);
  io.stdout(`  args: ${command.args.join(" ")}\n`);
  io.stdout(`${JSON.stringify({ mcpServers: { koichi: { command: command.command, args: command.args } } }, null, 2)}\n`);
  return { exitCode: EXIT_CODES.SUCCESS, output: undefined };
}

export async function runDisconnectCommand(argv: string[], opts: DisconnectOptions = {}): Promise<{ exitCode: number; output: unknown }> {
  const io = opts.io ?? PROCESS_IO;
  const fail = (message: string): { exitCode: number; output: unknown } => {
    io.stderr(`error: ${message}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  };
  const parsed = parseDisconnect(argv);
  if (!parsed.ok) return fail(parsed.message);
  const stateDir = parsed.stateDirFlag ?? opts.stateDir ?? defaultStateDir();
  const inside = insideReason(stateDir);
  if (inside !== null) return fail(inside);
  const result = await withUserClient(stateDir, io, async (client) => {
    const listed = await client.request<{ clients: ClientRecordView[] }>("clients.list", {});
    const found = listed.clients.find((c) => c.name === parsed.name);
    if (!found) throw new Error(`no client named "${parsed.name}"`);
    if (found.kind !== "agent" || found.actsAsUser !== true) {
      throw new Error(`client "${parsed.name}" is not a connected program; use "koichi clients revoke ${parsed.name}"`);
    }
    const revoked = await client.request<{ clientId: string }>("clients.revoke", { client: found.clientId });
    const backend = opts.keyBackend ?? (await defaultKeyBackend().catch(() => null));
    if (backend !== null) await backend.delete(programKeyName(revoked.clientId)).catch(() => undefined);
    return { name: found.name, clientId: revoked.clientId };
  });
  if (!result.ok) return fail(result.error);
  io.stdout(`disconnected program ${result.value.name}: revoked client ${result.value.clientId} and removed its stored key\n`);
  return { exitCode: EXIT_CODES.SUCCESS, output: undefined };
}
