import { spawnSync } from "node:child_process";
import { resolveExecutable } from "../tools/run_cmd/resolve-exe.ts";
import { gitDriverOverrides } from "../tools/git/drivers.ts";
import { ensureEmptyHooksDir, hardenGitArgs } from "../tools/git/hardened.ts";
import { userGitEnv } from "../tools/git/identity.ts";
import { gitProbeEnv } from "../tools/git/repo-top.ts";

export interface GitOut {
  status: number;
  stdout: Buffer;
  stderr: string;
}

export interface LandGit {
  run(args: string[], input?: Buffer | string): GitOut;
  ok(args: string[], input?: Buffer | string): string;
}

export async function openLandGit(opts: {
  projectRoot: string;
  cwd: string;
  stateDir: string;
  indexFile: string;
}): Promise<LandGit> {
  const res = resolveExecutable("git", { projectRoot: opts.projectRoot, env: process.env });
  if (res.kind === "refused") throw new Error(res.reason);
  if (res.kind === "node-shim") throw new Error("git resolved to a batch shim, which is not supported");
  const gitBin = res.path;
  const hooks = ensureEmptyHooksDir(opts.stateDir);
  const env = { ...gitProbeEnv(opts.projectRoot, hooks), ...userGitEnv(gitBin, opts.cwd, hooks, opts.projectRoot) };
  const overrides = await gitDriverOverrides(gitBin, opts.cwd, env, hooks);
  const runEnv = { ...env, GIT_INDEX_FILE: opts.indexFile };
  const run = (args: string[], input?: Buffer | string): GitOut => {
    const p = spawnSync(gitBin, hardenGitArgs(args, hooks, overrides), {
      cwd: opts.cwd,
      env: runEnv,
      shell: false,
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 64 * 1024 * 1024,
      ...(input !== undefined ? { input } : {}),
    });
    if (p.error) throw p.error;
    return { status: p.status ?? 1, stdout: p.stdout as Buffer, stderr: String(p.stderr ?? "") };
  };
  return {
    run,
    ok(args, input) {
      const r = run(args, input);
      if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.trim().slice(0, 500)}`);
      return r.stdout.toString("utf8").trim();
    },
  };
}
