import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { SqlDb as Database } from "../../../core/sqlite.ts";
import { sanitizeLine } from "../helpers.ts";
import { collectRealEnvContext, userConfigPathFor } from "./context.ts";
import { runDaemonChecks } from "./daemon.ts";
import { runLspChecks } from "./lsp.ts";
import { runSetupChecks } from "./setup.ts";
import { runTerminalChecks } from "./terminal.ts";
import type { EnvCheck, EnvContext } from "./types.ts";

export const ENV_USAGE = "usage: cli.ts doctor env [--json] [--probe] [--state-dir dir] [--project-root dir]";

export function harnessRootFor(url: string): string {
  return resolve(dirname(fileURLToPath(url)), "../../../..");
}

export async function runEnvChecks(ctx: EnvContext, opts: { probe: boolean }): Promise<EnvCheck[]> {
  return [...(await runTerminalChecks(ctx, opts.probe)), ...runDaemonChecks(ctx), ...runSetupChecks(ctx), ...runLspChecks(ctx)];
}

export function envExitCode(checks: EnvCheck[]): number {
  return checks.some((c) => c.level === "error") ? 1 : 0;
}

export function formatEnvText(checks: EnvCheck[]): string {
  const lines = ["doctor env"];
  for (const c of checks) {
    const fix = c.fix ? ` (fix: ${sanitizeLine(c.fix)})` : "";
    lines.push(`- [${c.level}] ${c.group}: ${sanitizeLine(c.message)}${fix}`);
  }
  return lines.join("\n");
}

export function formatEnvJson(checks: EnvCheck[]): {
  mode: string;
  checks: { group: string; level: string; code: string; message: string; fix?: string }[];
} {
  return {
    mode: "env",
    checks: checks.map((c) => ({
      group: c.group,
      level: c.level,
      code: c.code,
      message: sanitizeLine(c.message),
      ...(c.fix !== undefined ? { fix: sanitizeLine(c.fix) } : {}),
    })),
  };
}

const ENV_GLOBAL_FLAGS = new Set(["--state-dir", "--project-root", "--db", "--harness-root", "--allowed-roots"]);

export interface EnvCmdOptions {
  db: Database;
  projectRoot: string;
  stateDir: string;
  harnessRoot?: string;
}

export async function runDoctorEnvCommand(
  rawArgs: string[],
  opts: EnvCmdOptions,
): Promise<{ exitCode: number; output: unknown }> {
  let json = false;
  let probe = false;
  let seenEnv = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i]!;
    if (!seenEnv && a === "env") {
      seenEnv = true;
      continue;
    }
    if (a === "--json") json = true;
    else if (a === "--probe") probe = true;
    else if (ENV_GLOBAL_FLAGS.has(a.split("=")[0]!)) {
      if (!a.includes("=")) i++;
    } else if (a.startsWith("--")) {
      return { exitCode: 2, output: ENV_USAGE };
    } else {
      return { exitCode: 2, output: ENV_USAGE };
    }
  }
  const harnessRoot = opts.harnessRoot ?? harnessRootFor(import.meta.url);
  const ctx = await collectRealEnvContext({
    stateDir: opts.stateDir,
    harnessRoot,
    configPath: userConfigPathFor(opts.stateDir),
    projectRoot: opts.projectRoot,
    db: opts.db,
  });
  const checks = await runEnvChecks(ctx, { probe });
  if (json) return { exitCode: envExitCode(checks), output: formatEnvJson(checks) };
  return { exitCode: envExitCode(checks), output: formatEnvText(checks) };
}
