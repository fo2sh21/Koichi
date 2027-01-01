import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseSingleFlag, withoutFlags } from "../core/cli-flags.ts";
import { writeCredentialFile } from "../daemon/auth/credential.ts";
import { fingerprint, generateKeyPair } from "../daemon/auth/handshake.ts";
import { ClientKind, Scope } from "../protocol/common.ts";
import { connectDaemon } from "./daemon-connect.ts";
import { EXIT_CODES } from "./exec/exec.ts";
import { KOICHI_VERSION } from "./version.ts";
import type { ClientInfo, DaemonClient } from "../client/types.ts";

export interface ClientsIO {
  stdout(data: string): void;
  stderr(data: string): void;
}

const CLIENTS_INFO: ClientInfo = { name: "koichi-clients", version: KOICHI_VERSION, kind: "human" };

const ADD_USAGE = "usage: cli.ts clients add --name <n> --kind human|agent --scopes <a,b,...> --out <file> [--projects <p1,p2>] [--state-dir dir]";
const REVOKE_USAGE = "usage: cli.ts clients revoke <name|id> [--state-dir dir]";
const RENAME_USAGE = "usage: cli.ts clients rename <name|id> <new> [--state-dir dir]";

interface ParsedArgs {
  flags: Map<string, string | true>;
  positionals: string[];
}

function splitArgs(raw: string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const arg = raw[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      i++;
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      flags.set(arg.slice(0, eq), arg.slice(eq + 1));
      i++;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined || next.startsWith("--")) {
      flags.set(arg, true);
      i++;
      continue;
    }
    flags.set(arg, next);
    i += 2;
  }
  return { flags, positionals };
}

function flagValue(flags: Map<string, string | true>, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface ClientRecordView {
  clientId: string;
  name: string;
  kind: string;
  scopes: string[];
  projects: string[];
  createdAt: string;
  actsAsUser?: true;
  maxRuns?: number;
}

async function withClient(
  stateDir: string | undefined,
  io: ClientsIO,
  fn: (client: DaemonClient) => Promise<void>,
): Promise<{ exitCode: number; output: unknown } | null> {
  let client: DaemonClient | null = null;
  try {
    client = await connectDaemon(stateDir, false, undefined, () => {}, CLIENTS_INFO);
  } catch (e) {
    io.stderr(`error: cannot connect to daemon: ${errorMessage(e)}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  }
  try {
    await fn(client);
    return null;
  } catch (e) {
    io.stderr(`error: ${errorMessage(e)}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  } finally {
    try {
      await client.close();
    } catch {}
  }
}

async function runAdd(
  args: ParsedArgs,
  stateDir: string | undefined,
  io: ClientsIO,
): Promise<{ exitCode: number; output: unknown }> {
  const name = flagValue(args.flags, "--name");
  const kindRaw = flagValue(args.flags, "--kind");
  const scopesRaw = flagValue(args.flags, "--scopes");
  const out = flagValue(args.flags, "--out");
  const projectsRaw = flagValue(args.flags, "--projects");
  if (!name || !kindRaw || !scopesRaw || !out) {
    io.stderr(`error: ${ADD_USAGE}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  }
  if (ClientKind.safeParse(kindRaw).success !== true) {
    io.stderr(`error: invalid --kind ${kindRaw}, expected human|agent\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  }
  const kind = kindRaw as "human" | "agent";
  const scopes: ("read" | "operate" | "approve" | "admin")[] = [];
  for (const part of scopesRaw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const parsed = Scope.safeParse(trimmed);
    if (parsed.success !== true) {
      io.stderr(`error: invalid --scopes value ${trimmed}, expected read|operate|approve|admin\n`);
      return { exitCode: EXIT_CODES.ERROR, output: undefined };
    }
    scopes.push(parsed.data);
  }
  if (scopes.length === 0) {
    io.stderr(`error: ${ADD_USAGE}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  }
  const outPath = resolve(out);
  if (existsSync(outPath)) {
    io.stderr(`error: --out ${out} already exists\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  }
  const projects = projectsRaw === undefined ? undefined : projectsRaw.split(",").map((s) => s.trim()).filter((s) => s.length > 0).map((s) => resolve(s));
  const keys = generateKeyPair();
  return (
    (await withClient(stateDir, io, async (client) => {
      const added = await client.request<{ client: ClientRecordView }>("clients.add", {
        name,
        kind,
        scopes,
        ...(projects !== undefined ? { projects } : {}),
        publicKey: keys.publicKey,
      });
      const host = client.hello["host"] as { daemonId?: unknown; publicKey?: unknown } | undefined;
      if (!host || typeof host.daemonId !== "string" || typeof host.publicKey !== "string") {
        throw new Error("daemon host identity is missing or invalid");
      }
      try {
        writeCredentialFile(outPath, {
          daemonId: host.daemonId,
          clientId: added.client.clientId,
          privateKey: keys.privateKey,
          hostFingerprint: fingerprint(host.publicKey),
        });
      } catch (e) {
        await client.request("clients.revoke", { client: added.client.clientId }).catch(() => {});
        throw new Error(`cannot write credential file ${out}: ${errorMessage(e)}`);
      }
      io.stdout(`added client ${added.client.name} (${added.client.clientId}) kind=${added.client.kind} scopes=${added.client.scopes.join(",")} credential: ${out}\n`);
    })) ?? { exitCode: EXIT_CODES.SUCCESS, output: undefined }
  );
}

async function runList(
  args: ParsedArgs,
  stateDir: string | undefined,
  io: ClientsIO,
): Promise<{ exitCode: number; output: unknown }> {
  const json = args.flags.get("--json") === true;
  return (
    (await withClient(stateDir, io, async (client) => {
      const res = await client.request<{ clients: ClientRecordView[] }>("clients.list", {});
      if (json) {
        io.stdout(`${JSON.stringify(res, null, 2)}\n`);
        return;
      }
      const lines = ["name kind actsAsUser maxRuns scopes projects created"];
      for (const c of res.clients) {
        lines.push(
          `${c.name} ${c.kind} ${c.actsAsUser === true ? "true" : "false"} ${c.maxRuns ?? "-"} ${c.scopes.join(",")} ${c.projects.length > 0 ? c.projects.join(",") : "-"} ${c.createdAt}`,
        );
      }
      io.stdout(`${lines.join("\n")}\n`);
    })) ?? { exitCode: EXIT_CODES.SUCCESS, output: undefined }
  );
}

async function runRevoke(
  args: ParsedArgs,
  stateDir: string | undefined,
  io: ClientsIO,
): Promise<{ exitCode: number; output: unknown }> {
  const target = args.positionals[0];
  if (!target) {
    io.stderr(`error: ${REVOKE_USAGE}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  }
  return (
    (await withClient(stateDir, io, async (client) => {
      const res = await client.request<{ clientId: string }>("clients.revoke", { client: target });
      io.stdout(`revoked client ${res.clientId}\n`);
    })) ?? { exitCode: EXIT_CODES.SUCCESS, output: undefined }
  );
}

async function runRename(
  args: ParsedArgs,
  stateDir: string | undefined,
  io: ClientsIO,
): Promise<{ exitCode: number; output: unknown }> {
  const target = args.positionals[0];
  const newName = args.positionals[1];
  if (!target || !newName) {
    io.stderr(`error: ${RENAME_USAGE}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  }
  return (
    (await withClient(stateDir, io, async (client) => {
      const res = await client.request<{ client: ClientRecordView }>("clients.rename", { client: target, name: newName });
      io.stdout(`renamed client ${res.client.name} (${res.client.clientId})\n`);
    })) ?? { exitCode: EXIT_CODES.SUCCESS, output: undefined }
  );
}

export async function runClientsCommand(
  argv: string[],
  opts: { stateDir?: string; io?: ClientsIO },
): Promise<{ exitCode: number; output: unknown }> {
  const io: ClientsIO = opts.io ?? {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  };
  const stateFlag = parseSingleFlag(argv, "--state-dir");
  if (!stateFlag.ok) {
    io.stderr(`error: ${stateFlag.message}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  }
  const rootFlag = parseSingleFlag(argv, "--project-root");
  if (!rootFlag.ok) {
    io.stderr(`error: ${rootFlag.message}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  }
  const args = splitArgs(withoutFlags(argv, ["--state-dir", "--project-root"]));
  const sub = args.positionals[0];
  const rest: ParsedArgs = { flags: args.flags, positionals: args.positionals.slice(1) };
  const stateDir = stateFlag.value ?? opts.stateDir;
  if (sub === "add") return runAdd(rest, stateDir, io);
  if (sub === "list") return runList(rest, stateDir, io);
  if (sub === "revoke") return runRevoke(rest, stateDir, io);
  if (sub === "rename") return runRename(rest, stateDir, io);
  io.stderr(`error: usage: cli.ts clients <add|list|revoke|rename> [--state-dir dir]\n`);
  return { exitCode: EXIT_CODES.ERROR, output: undefined };
}
