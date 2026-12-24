import { ensureEmptyHooksDir, hardenGitArgs, hardenedGitEnv } from "../git/hardened.ts";
import { lineEndingGitEnv, userGitEnv } from "../git/identity.ts";
import { withPushLogin } from "../git/push-login.ts";
import { gitDriverOverrides } from "../git/drivers.ts";
import { resolveExecutable } from "./resolve-exe.ts";
import { exeBaseOf, gitSubcommand } from "./table.ts";
import type { StageSpec } from "./exec.ts";

export interface GitHardenOpts {
  projectRoot: string;
  cwd: string;
  baseEnv: Record<string, string>;
  stateDir?: string;
}

// A rebase that stops for a missing committer or an editor leaves the repo half rebased. The author is left alone: each commit keeps its own.
function rebaseEnv(gitBin: string, emptyHooksDir: string, opts: GitHardenOpts): Record<string, string> {
  const user = userGitEnv(gitBin, opts.cwd, emptyHooksDir, opts.projectRoot);
  const committer = Object.fromEntries(Object.entries(user).filter(([key]) => key.startsWith("GIT_COMMITTER_")));
  return { ...committer, GIT_EDITOR: ":" };
}

export async function hardenGitStageSpecs(
  specs: StageSpec[],
  rawArgv: readonly (readonly string[])[],
  opts: GitHardenOpts,
): Promise<StageSpec[]> {
  const gitAt = new Set<number>();
  for (let i = 0; i < specs.length; i++) {
    if (exeBaseOf(rawArgv[i]?.[0] ?? "") === "git") gitAt.add(i);
  }
  if (gitAt.size === 0) return specs;
  const gitRes = resolveExecutable("git", { projectRoot: opts.projectRoot, env: process.env });
  if (gitRes.kind === "refused") throw new Error(gitRes.reason);
  if (gitRes.kind === "node-shim") throw new Error("git resolved to a batch shim, which is not supported");
  const emptyHooksDir = ensureEmptyHooksDir(opts.stateDir);
  const env = {
    ...hardenedGitEnv(opts.baseEnv, emptyHooksDir),
    ...lineEndingGitEnv(gitRes.path, opts.cwd, emptyHooksDir, opts.projectRoot),
  };
  const overrides = await gitDriverOverrides(gitRes.path, opts.cwd, env, emptyHooksDir);
  return specs.map((spec, i) => {
    if (!gitAt.has(i)) return spec;
    const sub = gitSubcommand(rawArgv[i]!.slice(1))[0];
    const args = hardenGitArgs(spec.args, emptyHooksDir, overrides);
    if (sub === "push") {
      return { ...spec, ...withPushLogin({ args, env }, { gitBin: gitRes.path, gitArgs: rawArgv[i]!.slice(1), cwd: opts.cwd, emptyHooksDir, projectRoot: opts.projectRoot }) };
    }
    return { ...spec, args, env: sub === "rebase" ? { ...env, ...rebaseEnv(gitRes.path, emptyHooksDir, opts) } : env };
  });
}
