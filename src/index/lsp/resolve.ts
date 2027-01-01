import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { containedIn, rootRealOf } from "../../tools/contracts.ts";
import { resolveNodeBin } from "../../tools/run_cmd/node-bin.ts";
import { resolveExecutable } from "../../tools/run_cmd/resolve-exe.ts";
import { findProjectTypeScript, isTypeScriptRow } from "./project-typescript.ts";
import {
  isRowEnabled,
  LSP_SERVERS,
  rowsForExtension,
  serverConfigOf,
  serverRow,
  type LspConfigInput,
  type LspServerRow,
} from "./registry.ts";

export interface ResolveContext {
  projectRoot: string;
  env: Record<string, string | undefined>;
  command?: readonly string[];
}

export interface ResolvedServerOk {
  ok: true;
  file: string;
  args: string[];
  program: string;
  version?: string;
  fromProject?: boolean;
  digest?: string;
}

export interface ResolvedServerFail {
  ok: false;
  reason: string;
}

export type ResolvedServer = ResolvedServerOk | ResolvedServerFail;

export interface ServerContext {
  projectRoot: string;
  env: Record<string, string | undefined>;
}

export interface ChosenServer {
  row: LspServerRow;
  server: ResolvedServerOk;
}

export type ServerStatus = "found" | "missing" | "disabled";

export interface ServerListing {
  name: string;
  tested: boolean;
  status: ServerStatus;
  program?: string;
  version?: string;
  reason?: string;
  fromProject?: boolean;
}

const JS_COMMAND = /\.(?:js|mjs|cjs)$/i;
const BATCH_COMMAND = /\.(?:cmd|bat)$/i;

function fail(reason: string): ResolvedServerFail {
  return { ok: false, reason };
}

function realPathOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function packageVersion(filePath: string): string | undefined {
  let dir = dirname(realPathOf(filePath));
  for (;;) {
    const pkgPath = join(dir, "package.json");
    let isFile = false;
    try {
      isFile = statSync(pkgPath).isFile();
    } catch {
      isFile = false;
    }
    if (isFile) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          const version = (parsed as Record<string, unknown>).version;
          if (typeof version === "string" && version.trim().length > 0) return version.trim();
        }
      } catch {
        return undefined;
      }
      return undefined;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function majorOf(version: string): number | null {
  const match = /^v?(\d+)(?:\.|$)/.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) ? major : null;
}

function withVersionCheck(
  row: LspServerRow,
  base: { file: string; args: string[]; program: string },
  version: string | undefined,
): ResolvedServer {
  if (row.name === "typescript") {
    if (version === undefined) {
      return fail("tsc needs TypeScript 7 or newer, but its version could not be read");
    }
    const major = majorOf(version);
    if (major === null || major < 7) {
      return fail(`tsc needs TypeScript 7 or newer, found ${version}`);
    }
  }
  return version === undefined ? { ok: true, ...base } : { ok: true, ...base, version };
}

function isInsideProject(projectRoot: string, own: string, real: string): boolean {
  const rootAbs = resolve(projectRoot);
  const rootReal = rootRealOf(projectRoot) ?? rootAbs;
  const roots = [rootAbs, rootReal];
  return roots.some((root) => containedIn(root, own) || containedIn(root, real));
}

function nodeBinRefusal(projectRoot: string, file: string): ResolvedServerFail | null {
  if (!isInsideProject(projectRoot, file, realPathOf(file))) return null;
  return fail(`${file} leads into the project and cannot run as a language server`);
}

function resolveConfiguredCommand(
  row: LspServerRow,
  command: readonly string[],
  ctx: ResolveContext,
): ResolvedServer {
  if (!Array.isArray(command) || command.length === 0) return fail("command must be a non-empty list of strings");
  if (!command.every((part) => typeof part === "string" && part.length > 0)) {
    return fail("command must be a non-empty list of strings");
  }
  const raw = command[0]!;
  if (!isAbsolute(raw)) return fail(`command must be an absolute path: ${raw}`);
  const abs = resolve(raw);
  try {
    if (!statSync(abs).isFile()) return fail(`command is not a file: ${raw}`);
  } catch {
    return fail(`command not found: ${raw}`);
  }
  let real: string;
  try {
    real = realpathSync.native(abs);
  } catch {
    return fail(`command not found: ${raw}`);
  }
  if (isInsideProject(ctx.projectRoot, abs, real)) {
    return fail(`${raw} is inside the project and cannot run as a language server`);
  }
  if (BATCH_COMMAND.test(abs)) {
    return fail(`${raw} is a batch file and cannot run without cmd.exe`);
  }
  const extra = [...command.slice(1)];
  if (JS_COMMAND.test(abs)) {
    const nodeBin = resolveNodeBin(ctx.projectRoot, ctx.env);
    if (!nodeBin.ok) return fail(nodeBin.reason);
    const nodeRefused = nodeBinRefusal(ctx.projectRoot, nodeBin.file);
    if (nodeRefused) return nodeRefused;
    return withVersionCheck(row, { file: nodeBin.file, args: [abs, ...extra], program: abs }, packageVersion(real));
  }
  return withVersionCheck(row, { file: abs, args: extra, program: abs }, packageVersion(real));
}

export function resolveServer(row: LspServerRow, ctx: ResolveContext): ResolvedServer {
  if (ctx.command !== undefined) return resolveConfiguredCommand(row, ctx.command, ctx);
  const exe = resolveExecutable(row.program, { projectRoot: ctx.projectRoot, env: ctx.env });
  if (exe.kind === "refused") return fail(exe.reason);
  const found = exe.kind === "node-shim" ? exe.script : exe.path;
  if (isInsideProject(ctx.projectRoot, found, realPathOf(found))) {
    return fail(`${found} leads into the project and cannot run as a language server`);
  }
  if (exe.kind === "node-shim") {
    const nodeBin = resolveNodeBin(ctx.projectRoot, ctx.env);
    if (!nodeBin.ok) return fail(nodeBin.reason);
    const nodeRefused = nodeBinRefusal(ctx.projectRoot, nodeBin.file);
    if (nodeRefused) return nodeRefused;
    const version = packageVersion(exe.script);
    return withVersionCheck(row, { file: nodeBin.file, args: [exe.script, ...row.args], program: exe.script }, version);
  }
  const version = packageVersion(exe.path);
  return withVersionCheck(row, { file: exe.path, args: [...row.args], program: exe.path }, version);
}

export function offerProjectTypeScript(
  config: LspConfigInput | undefined,
  ctx: ServerContext,
  ext?: string,
): ChosenServer | null {
  const row = serverRow("typescript");
  if (row === undefined) return null;
  if (ext !== undefined && !rowsForExtension(ext).some((r) => r.name === row.name)) return null;
  if (!isRowEnabled(row, config)) return null;
  for (const tsRow of LSP_SERVERS.filter(isTypeScriptRow)) {
    if (serverConfigOf(config, tsRow.name)?.command !== undefined) return null;
    if (resolveServer(tsRow, ctx).ok) return null;
  }
  const server = findProjectTypeScript(ctx.projectRoot, row);
  return server === null ? null : { row, server };
}

export function chooseServer(ext: string, config: LspConfigInput | undefined, ctx: ServerContext): ChosenServer | null {
  const rows = rowsForExtension(ext).sort((a, b) => a.priority - b.priority);
  for (const row of rows) {
    if (!isRowEnabled(row, config)) continue;
    const command = serverConfigOf(config, row.name)?.command;
    const resolved = resolveServer(row, command === undefined ? ctx : { ...ctx, command });
    if (resolved.ok) return { row, server: resolved };
  }
  return offerProjectTypeScript(config, ctx, ext);
}

export function listServers(config: LspConfigInput | undefined, ctx: ServerContext): ServerListing[] {
  const listings: ServerListing[] = [];
  for (const row of LSP_SERVERS) {
    if (!isRowEnabled(row, config)) {
      listings.push({ name: row.name, tested: row.tested, status: "disabled" });
      continue;
    }
    const command = serverConfigOf(config, row.name)?.command;
    const resolved = resolveServer(row, command === undefined ? ctx : { ...ctx, command });
    if (!resolved.ok) {
      listings.push({ name: row.name, tested: row.tested, status: "missing", reason: resolved.reason });
      continue;
    }
    listings.push({
      name: row.name,
      tested: row.tested,
      status: "found",
      program: resolved.program,
      ...(resolved.version === undefined ? {} : { version: resolved.version }),
    });
  }
  const offered = offerProjectTypeScript(config, ctx);
  if (offered !== null) {
    const index = listings.findIndex((entry) => entry.name === offered.row.name);
    if (index >= 0 && listings[index]?.status !== "found") {
      listings[index] = {
        name: offered.row.name,
        tested: offered.row.tested,
        status: "found",
        program: offered.server.program,
        ...(offered.server.version === undefined ? {} : { version: offered.server.version }),
        fromProject: true,
      };
    }
  }
  return listings;
}
