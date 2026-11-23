import { spawn, spawnSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { isCriticalDeniedPath, isSecretPath, isSelfConfigPath } from "../contracts.ts";
import { RAW_OUTPUT_CAP } from "../run_cmd/exec.ts";
import { resolveExecutable } from "../run_cmd/resolve-exe.ts";
import { ensureEmptyHooksDir, hardenGitArgs } from "./hardened.ts";
import { gitProbeEnv } from "./repo-top.ts";

export function isDotGitSegment(rel: string): boolean {
  return rel
    .split(/[/\\]/)
    .filter((s) => s.length > 0)
    .some((seg) => seg.toLowerCase() === ".git");
}

export function stagedEntryRefusal(
  rootReal: string,
  repoTopReal: string,
  rel: string,
  opts?: { stateDir?: string; harnessRoot?: string },
): string | null {
  if (rel.length === 0 || rel.startsWith("/") || isAbsolute(rel) || rel.split("/").some((s) => s === "..")) {
    return `staged file escapes project root: ${rel}`;
  }
  const targetAbs = join(repoTopReal, rel);
  if (isDotGitSegment(rel)) {
    return `staged file targets .git directory: ${rel}`;
  }
  if (isCriticalDeniedPath(targetAbs)) {
    return `staged file targets critical OS/user path: ${rel}`;
  }
  if (isSecretPath(targetAbs, opts?.stateDir)) {
    return `staged file is a secret path: ${rel}`;
  }
  if (isSelfConfigPath(targetAbs, opts?.harnessRoot)) {
    return `staged file is a self-config path: ${rel}`;
  }
  return null;
}

export function listStagedAsync(
  gitBin: string,
  cwd: string,
  env: Record<string, string>,
  emptyHooksDir: string,
  driverOverrides: readonly string[],
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(gitBin, hardenGitArgs(["diff", "--cached", "--name-only", "-z"], emptyHooksDir, driverOverrides), {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let over = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (over) return;
      bytes += chunk.length;
      if (bytes > RAW_OUTPUT_CAP) {
        over = true;
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.resume();
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (over) {
        reject(new Error("staged set too large to verify; refusing commit"));
        return;
      }
      if (code !== 0) {
        reject(new Error(`cannot verify staged set before commit (git diff --cached exit ${code})`));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8").split("\0").filter((s) => s.length > 0));
    });
  });
}

export function listStagedSync(projectRoot: string, rootReal: string): string[] | null {
  const gitRes = resolveExecutable("git", { projectRoot, env: process.env });
  if (gitRes.kind !== "file") return null;
  const emptyHooksDir = ensureEmptyHooksDir();
  const env = gitProbeEnv(projectRoot, emptyHooksDir);
  const proc = spawnSync(gitRes.path, hardenGitArgs(["diff", "--cached", "--name-only", "-z"], emptyHooksDir), {
    cwd: rootReal,
    env,
    shell: false,
    windowsHide: true,
    timeout: 15000,
  });
  if (proc.error || proc.status !== 0) return null;
  const out = (proc.stdout ?? Buffer.of()).toString("utf8").split("\0").filter((s) => s.length > 0);
  return out;
}
