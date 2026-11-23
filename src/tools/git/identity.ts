import { spawnSync } from "node:child_process";
import { childEnv } from "../run_cmd/env.ts";
import { hardenGitArgs } from "./hardened.ts";

const IDENTITY_KEYS = [
  ["user.name", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"],
  ["user.email", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"],
] as const;

const LINE_ENDING_KEYS = ["core.autocrlf", "core.eol", "core.safecrlf"] as const;

function readConfig(gitBin: string, cwd: string, emptyHooksDir: string, key: string, projectRoot: string): string | null {
  const proc = spawnSync(gitBin, hardenGitArgs(["config", "--get", key], emptyHooksDir), {
    cwd,
    env: childEnv(projectRoot),
    shell: false,
    windowsHide: true,
    timeout: 15000,
    encoding: "utf8",
  });
  if (proc.error || proc.status !== 0) return null;
  const value = String(proc.stdout ?? "").trim();
  return value.length > 0 && !/[\0\r\n]/.test(value) ? value : null;
}

export function userGitEnv(
  gitBin: string,
  cwd: string,
  emptyHooksDir: string,
  projectRoot: string,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, authorVar, committerVar] of IDENTITY_KEYS) {
    const fromConfig = readConfig(gitBin, cwd, emptyHooksDir, key, projectRoot);
    const author = source[authorVar] ?? fromConfig;
    const committer = source[committerVar] ?? fromConfig;
    if (author) out[authorVar] = author;
    if (committer) out[committerVar] = committer;
  }
  let count = 0;
  for (const key of LINE_ENDING_KEYS) {
    const value = readConfig(gitBin, cwd, emptyHooksDir, key, projectRoot);
    if (value === null) continue;
    out[`GIT_CONFIG_KEY_${count}`] = key;
    out[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  if (count > 0) out["GIT_CONFIG_COUNT"] = String(count);
  return out;
}
