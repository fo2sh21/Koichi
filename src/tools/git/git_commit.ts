import { spawn } from "node:child_process";
import { isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { scrubSecrets } from "../../core/event-log.ts";
import { containsSecretValue } from "../../core/state-dir.ts";
import {
  containedIn,
  deriveValidate,
  isCriticalDeniedPath,
  isSecretPath,
  isSelfConfigPath,
  resolveInAllowedRoots,
  rootRealOf,
  verifyCanonicalExistingChain,
  type Classification,
  type ResolvedTarget,
  type ToolContext,
  type ToolDef,
} from "../contracts.ts";
import { foldRunCmd, RAW_OUTPUT_CAP, renderCapturedBounded } from "../run_cmd/exec.ts";
import { secretBoundaryLookahead } from "../../core/scrub.ts";
import { resolveExecutable } from "../run_cmd/resolve-exe.ts";
import { isDotGitSegment, listStagedAsync, listStagedSync, stagedEntryRefusal } from "./commit-screen.ts";
import { gitDriverOverrides } from "./drivers.ts";
import { ensureEmptyHooksDir, hardenGitArgs } from "./hardened.ts";
import { userGitEnv } from "./identity.ts";
import { gitProbeEnv, repoTopLevelAsync, repoTopLevelSync } from "./repo-top.ts";

export const gitCommitInputSchema = z.strictObject({
  message: z.string().min(1).max(4000),
  paths: z.array(z.string().min(1).max(1024)).min(1).max(500).optional(),
});

export interface GitCommitArgs {
  message: string;
  paths?: string[];
}

export type GitCommitResult =
  | { commit: string; message: string; paths: string[]; output: string }
  | { ok: false; exitCode: number | null; output: string };

interface CheckedGitCommit extends ResolvedTarget {
  inProjectRoot: boolean;
  matchedRootReal: string;
  autoRoot?: string;
  relPaths: string[];
  message: string;
  rawPaths: string[];
}

interface GitInvocationResult {
  exitCode: number | null;
  stdout: string;
  output: string;
}

function policyRefusal(
  targetAbs: string,
  dotRel: string,
  p: string,
  opts?: { stateDir?: string; harnessRoot?: string },
): string | null {
  if (isDotGitSegment(dotRel)) return `path targets .git directory: ${p}`;
  if (isCriticalDeniedPath(targetAbs)) return `critical OS/user path denied: ${p}`;
  if (isSecretPath(targetAbs, opts?.stateDir)) return `secret path refused: ${p}`;
  if (isSelfConfigPath(targetAbs, opts?.harnessRoot)) return `self-config path refused: ${p}`;
  return null;
}

function checkGitCommit(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean },
): CheckedGitCommit | { reason: string } {
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const rec = args as Record<string, unknown>;
  const msg = rec.message;
  if (typeof msg !== "string" || msg.trim().length === 0) {
    return { reason: "commit message must be a non-empty string" };
  }
  if (msg.length > 4000) {
    return { reason: "commit message exceeds 4000 characters" };
  }
  if (msg.includes("\0")) {
    return { reason: "commit message contains NUL byte" };
  }
  if (containsSecretValue(msg)) {
    return { reason: "commit message matches a secret value pattern" };
  }

  const rootReal = rootRealOf(projectRoot);
  if (!rootReal) {
    return { reason: "project root unreachable" };
  }

  const rawPaths: string[] = [];
  const relPaths: string[] = [];
  const repoTopReal = repoTopLevelSync(projectRoot, rootReal) ?? rootReal;
  let anyOutside = false;
  if (rec.paths !== undefined) {
    if (!Array.isArray(rec.paths)) return { reason: "paths must be an array of strings" };
    if (rec.paths.length === 0) return { reason: "paths must not be empty when provided" };
    if (rec.paths.length > 500) return { reason: "paths exceeds maximum of 500 entries" };
    for (const p of rec.paths) {
      if (typeof p !== "string" || p.length === 0 || p.length > 1024) {
        return { reason: "each path must be a 1..1024 character string" };
      }
      const r = resolveInAllowedRoots(projectRoot, opts?.allowedRoots ?? [], p, opts?.autoTier === true ? { autoTier: true } : undefined);
      if (r.status === "unreadable") return { reason: `path unreachable: ${p} (${r.detail})` };
      if (r.status === "ok" || r.status === "missing") {
        const targetAbs = r.status === "ok" ? r.abs : r.candidateAbs;
        if (!r.inProjectRoot && !containedIn(repoTopReal, targetAbs)) {
          return { reason: `path escapes project root: ${p}` };
        }
        const rel = relative(rootReal, targetAbs);
        const refused = policyRefusal(targetAbs, r.inProjectRoot ? rel : relative(repoTopReal, targetAbs), p, opts);
        if (refused) return { reason: refused };
        if (!r.inProjectRoot) anyOutside = true;
        rawPaths.push(p);
        relPaths.push(rel.length === 0 ? "." : rel.replace(/\\/g, "/"));
        continue;
      }
      const lexicalAbs = isAbsolute(p) ? p : resolve(rootReal, p);
      const againstRepo = verifyCanonicalExistingChain(repoTopReal, lexicalAbs);
      if (!againstRepo.ok) return { reason: `path escapes project root: ${p}` };
      const targetAbs = againstRepo.canonicalTarget;
      if (!containedIn(repoTopReal, targetAbs)) return { reason: `path escapes project root: ${p}` };
      const refused = policyRefusal(targetAbs, relative(repoTopReal, targetAbs), p, opts);
      if (refused) return { reason: refused };
      if (!containedIn(rootReal, targetAbs)) anyOutside = true;
      const rel = relative(rootReal, targetAbs);
      rawPaths.push(p);
      relPaths.push(rel.length === 0 ? "." : rel.replace(/\\/g, "/"));
    }
  } else {
    const staged = listStagedSync(projectRoot, rootReal);
    if (staged) {
      for (const rel of staged) {
        const refusal = stagedEntryRefusal(rootReal, repoTopReal, rel, opts);
        if (refusal) return { reason: refusal };
        if (!containedIn(rootReal, join(repoTopReal, rel))) anyOutside = true;
      }
    }
  }

  return {
    abs: rootReal,
    size: 0,
    exists: true,
    inProjectRoot: !anyOutside,
    matchedRootReal: rootReal,
    relPaths,
    message: msg,
    rawPaths,
  };
}

function runGitInvocation(
  gitBin: string,
  cwd: string,
  env: Record<string, string>,
  emptyHooksDir: string,
  gitArgs: readonly string[],
  driverOverrides: readonly string[],
): Promise<GitInvocationResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(gitBin, hardenGitArgs(gitArgs, emptyHooksDir, driverOverrides), {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const combinedChunks: Buffer[] = [];
    let outBytes = 0;
    let combinedBytes = 0;
    const appendCapped = (chunks: Buffer[], chunk: Buffer, current: number): number => {
      const limit = RAW_OUTPUT_CAP + secretBoundaryLookahead();
      if (current >= limit) return current;
      const room = limit - current;
      chunks.push(room >= chunk.length ? chunk : chunk.subarray(0, room));
      return current + Math.min(room, chunk.length);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      outBytes = appendCapped(outChunks, chunk, outBytes);
      combinedBytes = appendCapped(combinedChunks, chunk, combinedBytes);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      combinedBytes = appendCapped(combinedChunks, chunk, combinedBytes);
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      resolve({
        exitCode: code,
        stdout: renderCapturedBounded(Buffer.concat(outChunks)),
        output: renderCapturedBounded(Buffer.concat(combinedChunks)),
      });
    });
  });
}

async function runGitCommit(args: unknown, ctx: ToolContext): Promise<GitCommitResult> {
  const checked = checkGitCommit(args, ctx.projectRoot, {
    allowedRoots: ctx.allowedRoots,
    stateDir: ctx.stateDir,
    harnessRoot: ctx.harnessRoot,
  });
  if ("reason" in checked) {
    throw new Error(checked.reason);
  }
  const gitRes = resolveExecutable("git", { projectRoot: ctx.projectRoot, env: process.env });
  if (gitRes.kind === "refused") {
    throw new Error(gitRes.reason);
  }
  if (gitRes.kind === "node-shim") {
    throw new Error("git resolved to a batch shim, which is not supported");
  }
  const gitBin = gitRes.path;
  const cwd = checked.matchedRootReal;
  const emptyHooksDir = ensureEmptyHooksDir(ctx.stateDir);
  const env = { ...gitProbeEnv(ctx.projectRoot, emptyHooksDir), ...userGitEnv(gitBin, cwd, emptyHooksDir, ctx.projectRoot) };
  const overrides = await gitDriverOverrides(gitBin, cwd, env, emptyHooksDir);

  let addOutput = "";
  if (checked.relPaths.length > 0) {
    const addRes = await runGitInvocation(gitBin, cwd, env, emptyHooksDir, [
      "add",
      "--",
      ...checked.relPaths,
    ], overrides);
    addOutput = addRes.output;
    if (addRes.exitCode !== 0) {
      return {
        ok: false,
        exitCode: addRes.exitCode,
        output: scrubSecrets(addOutput) as string,
      };
    }
  }

  const staged = await listStagedAsync(gitBin, cwd, env, emptyHooksDir, overrides);
  const repoTopReal = (await repoTopLevelAsync(gitBin, cwd, env, emptyHooksDir, overrides)) ?? cwd;
  for (const rel of staged) {
    const refusal = stagedEntryRefusal(cwd, repoTopReal, rel, { stateDir: ctx.stateDir, harnessRoot: ctx.harnessRoot });
    if (refusal) {
      throw new Error(refusal);
    }
  }

  const commitArgs: string[] =
    checked.relPaths.length > 0
      ? ["commit", "-m", checked.message, "--", ...checked.relPaths]
      : ["commit", "-m", checked.message];
  const commitRes = await runGitInvocation(gitBin, cwd, env, emptyHooksDir, commitArgs, overrides);
  const combined = [addOutput, commitRes.output].filter((s) => s.length > 0).join("\n");
  if (commitRes.exitCode !== 0) {
    return {
      ok: false,
      exitCode: commitRes.exitCode,
      output: scrubSecrets(combined) as string,
    };
  }

  const revRes = await runGitInvocation(gitBin, cwd, env, emptyHooksDir, ["rev-parse", "HEAD"], overrides);
  if (revRes.exitCode !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${scrubSecrets(revRes.output)}`);
  }

  return {
    commit: revRes.stdout.trim(),
    message: checked.message,
    paths: checked.rawPaths,
    output: scrubSecrets(combined) as string,
  };
}

export const gitCommitTool: ToolDef = {
  name: "git_commit",
  version: "1.0.0",
  description: "Stage specified project paths or commit already-staged changes.",
  inputSchema: gitCommitInputSchema,
  schemaVersion: 1,
  tier: "write",
  effectClass: "git_commit",
  reversibility: "compensable",
  checkpointWorkspace: true,
  classify: (args, ctx): Classification => {
    const r = checkGitCommit(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
      ...(ctx.autoTier !== undefined ? { autoTier: ctx.autoTier } : {}),
    });
    if ("reason" in r) throw new Error(r.reason);
    return {
      effectClass: "git_commit",
      readOnly: false,
      grantKey: "git_commit",
      outsideWrite: !r.inProjectRoot,
      runsProjectCode: false,
    };
  },
  classifyRange: ["git_commit"],
  fold: (result, maxChars) => foldRunCmd(result, maxChars),
  validate: deriveValidate(gitCommitInputSchema, (args, projectRoot) => {
    const r = checkGitCommit(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkGitCommit(args, projectRoot, opts),
  run: (args, ctx) => runGitCommit(args, ctx),
};
