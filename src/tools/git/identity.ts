import { spawnSync } from "node:child_process";
import { childEnv } from "../run_cmd/env.ts";
import { hardenGitArgs } from "./hardened.ts";

const IDENTITY_KEYS = [
  ["user.name", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"],
  ["user.email", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"],
] as const;

const LINE_ENDING_KEYS = ["core.autocrlf", "core.eol", "core.safecrlf"] as const;

const CONFIG_LOCATION_ENV = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"] as const;

export function configProbeEnv(projectRoot: string, source: Record<string, string | undefined>): Record<string, string> {
  const env = childEnv(projectRoot, source);
  for (const key of CONFIG_LOCATION_ENV) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function readConfig(
  gitBin: string,
  cwd: string,
  emptyHooksDir: string,
  key: string,
  projectRoot: string,
  source: Record<string, string | undefined> = process.env,
): string | null {
  const proc = spawnSync(gitBin, hardenGitArgs(["config", "--get", key], emptyHooksDir), {
    cwd,
    env: configProbeEnv(projectRoot, source),
    shell: false,
    windowsHide: true,
    timeout: 15000,
    encoding: "utf8",
  });
  if (proc.error || proc.status !== 0) return null;
  const value = String(proc.stdout ?? "").trim();
  return value.length > 0 && !/[\0\r\n]/.test(value) ? value : null;
}

export function lineEndingGitEnv(
  gitBin: string,
  cwd: string,
  emptyHooksDir: string,
  projectRoot: string,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  let count = 0;
  for (const key of LINE_ENDING_KEYS) {
    const value = readConfig(gitBin, cwd, emptyHooksDir, key, projectRoot, source);
    if (value === null) continue;
    out[`GIT_CONFIG_KEY_${count}`] = key;
    out[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  if (count > 0) out["GIT_CONFIG_COUNT"] = String(count);
  return out;
}

export function userGitEnv(
  gitBin: string,
  cwd: string,
  emptyHooksDir: string,
  projectRoot: string,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out = lineEndingGitEnv(gitBin, cwd, emptyHooksDir, projectRoot, source);
  for (const [key, authorVar, committerVar] of IDENTITY_KEYS) {
    const fromConfig = readConfig(gitBin, cwd, emptyHooksDir, key, projectRoot, source);
    const author = source[authorVar] ?? fromConfig;
    const committer = source[committerVar] ?? fromConfig;
    if (author) out[authorVar] = author;
    if (committer) out[committerVar] = committer;
  }
  return out;
}
