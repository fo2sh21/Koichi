import { ensureEmptyHooksDir, hardenGitArgs, hardenedGitEnv } from "../git/hardened.ts";
import { lineEndingGitEnv } from "../git/identity.ts";
import { gitDriverOverrides } from "../git/drivers.ts";
import { resolveExecutable } from "./resolve-exe.ts";
import { exeBaseOf } from "./table.ts";
import type { StageSpec } from "./exec.ts";

export interface GitHardenOpts {
  projectRoot: string;
  cwd: string;
  baseEnv: Record<string, string>;
  stateDir?: string;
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
  return specs.map((spec, i) =>
    gitAt.has(i) ? { ...spec, args: hardenGitArgs(spec.args, emptyHooksDir, overrides), env } : spec,
  );
}
