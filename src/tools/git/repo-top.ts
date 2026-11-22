import { spawn, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { childEnv } from "../run_cmd/env.ts";
import { resolveExecutable } from "../run_cmd/resolve-exe.ts";
import { ensureEmptyHooksDir, hardenGitArgs, hardenedGitEnv } from "./hardened.ts";

function canonicalTop(out: string): string | null {
  const trimmed = out.trim().split("\n")[0]!.trim();
  if (!trimmed) return null;
  try {
    return realpathSync(trimmed);
  } catch {
    return trimmed;
  }
}

export function gitProbeEnv(projectRoot: string, emptyHooksDir: string): Record<string, string> {
  const base = childEnv(projectRoot);
  delete base["GIT_CEILING_DIRECTORIES"];
  return hardenedGitEnv(base, emptyHooksDir);
}

export function repoTopLevelSync(projectRoot: string, rootReal: string): string | null {
  const gitRes = resolveExecutable("git", { projectRoot, env: process.env });
  if (gitRes.kind !== "file") return null;
  const emptyHooksDir = ensureEmptyHooksDir();
  const env = gitProbeEnv(projectRoot, emptyHooksDir);
  const proc = spawnSync(gitRes.path, hardenGitArgs(["rev-parse", "--show-toplevel"], emptyHooksDir), {
    cwd: rootReal,
    env,
    shell: false,
    windowsHide: true,
    timeout: 15000,
    encoding: "utf8",
  });
  if (proc.error || proc.status !== 0) return null;
  return canonicalTop(String(proc.stdout ?? ""));
}

export function repoTopLevelAsync(
  gitBin: string,
  cwd: string,
  env: Record<string, string>,
  emptyHooksDir: string,
  driverOverrides: readonly string[],
): Promise<string | null> {
  return new Promise((resolvePromise) => {
    const child = spawn(gitBin, hardenGitArgs(["rev-parse", "--show-toplevel"], emptyHooksDir, driverOverrides), {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    child.stderr?.resume();
    child.on("error", () => resolvePromise(null));
    child.on("close", (code) => {
      if (code !== 0) {
        resolvePromise(null);
        return;
      }
      resolvePromise(canonicalTop(Buffer.concat(chunks).toString("utf8")));
    });
  });
}
