import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import {
  deriveValidate,
  resolveInAllowedRoots,
  rootRealOf,
  type Classification,
  type ResolvedTarget,
  type ToolContext,
  type ToolDef,
} from "./contracts.ts";
import { childEnv } from "./run_cmd/env.ts";
import { collectGhFileOperands, ghOutsideWrite, isGhSelfConfigWriteTarget, screenGhOperands } from "./gh-files.ts";
import { foldRunCmd, RAW_OUTPUT_CAP, renderCapturedBounded } from "./run_cmd/exec.ts";
import { secretBoundaryLookahead } from "../core/scrub.ts";
import { killProcessTree } from "./run_cmd/kill.ts";
import { resolveExecutable } from "./run_cmd/resolve-exe.ts";
import { resolveNodeBin } from "./run_cmd/node-bin.ts";

export const ghInputSchema = z.strictObject({
  args: z.array(z.string().min(1).max(4000)).min(1).max(64),
  cwd: z.string().min(1).max(1024).optional(),
  timeoutSeconds: z.number().int().positive().max(300).optional(),
});

export interface GhResult {
  exitCode: number | null;
  output: string;
  truncated: boolean;
  timedOut?: true;
}

const READ_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pr: new Set(["list", "view", "status", "diff", "checks"]),
  issue: new Set(["list", "view", "status"]),
  repo: new Set(["list", "view"]),
  run: new Set(["list", "view"]),
  workflow: new Set(["list", "view"]),
  release: new Set(["list", "view"]),
  search: new Set(["code", "commits", "issues", "prs", "repos"]),
  auth: new Set(["status"]),
};

const VALUE_FLAGS = new Set([
  "-X",
  "--method",
  "-R",
  "--repo",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "-H",
  "--header",
  "--hostname",
  "-q",
  "--jq",
  "-t",
  "--template",
]);

function extractNonFlags(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      if (VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

function isReadOnlyApi(args: readonly string[]): boolean {
  let hasEndpoint = false;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      if (i + 1 < args.length) hasEndpoint = true;
      break;
    }
    if (a === "--help" || a === "-h" || a === "--version") return false;
    if (
      a === "-f" ||
      a.startsWith("-f") ||
      a === "-F" ||
      a.startsWith("-F") ||
      a === "--raw-field" ||
      a.startsWith("--raw-field=") ||
      a === "--field" ||
      a.startsWith("--field=") ||
      a === "--input" ||
      a.startsWith("--input=")
    ) {
      return false;
    }
    if (a === "-X" || a === "--method") {
      const method = args[i + 1];
      if (method === undefined) return false;
      const upper = method.toUpperCase();
      if (upper !== "GET" && upper !== "HEAD") return false;
      i += 1;
      continue;
    }
    if (a.startsWith("-X") && a.length > 2) {
      const raw = a.slice(2);
      const method = (raw.startsWith("=") ? raw.slice(1) : raw).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      continue;
    }
    if (a.startsWith("--method=")) {
      const method = a.slice("--method=".length).toUpperCase();
      if (method !== "GET" && method !== "HEAD") return false;
      continue;
    }
    if (a.startsWith("-")) {
      if (VALUE_FLAGS.has(a)) i += 1;
      continue;
    }
    hasEndpoint = true;
  }
  return hasEndpoint;
}

export function classifyGh(
  args: readonly string[],
  cwdOpts?: { cwdAbs: string; projectRoot: string; allowedRoots: readonly string[]; harnessRoot?: string },
): Classification {
  const nonFlags = extractNonFlags(args);
  const grantKey =
    nonFlags.length >= 2
      ? `gh:${nonFlags[0]} ${nonFlags[1]}`
      : nonFlags.length === 1
        ? `gh:${nonFlags[0]}`
        : "gh";
  const hasHelpOrVersion = args.some((a) => a === "--help" || a === "-h" || a === "--version");
  const sub1 = args.length > 0 && !args[0]!.startsWith("-") ? args[0]! : undefined;
  const sub2 = nonFlags.length >= 2 && nonFlags[0] === sub1 ? nonFlags[1] : undefined;

  let isRead = false;
  if (!hasHelpOrVersion && sub1 !== undefined) {
    if (sub1 === "status") {
      isRead = true;
    } else if (sub1 === "api") {
      isRead = isReadOnlyApi(args);
    } else if (sub2 !== undefined && READ_SUBCOMMANDS[sub1]?.has(sub2)) {
      isRead = true;
    }
  }

  const selfConfigWrite = cwdOpts
    ? collectGhFileOperands(args).writes.some((w) => isGhSelfConfigWriteTarget(w, cwdOpts.cwdAbs, cwdOpts.harnessRoot))
    : false;

  return {
    effectClass: selfConfigWrite ? "self_config" : isRead ? "network_call" : "external_service",
    // Keep readOnly: false so gateway/chain.ts always asks instead of applying the webGet exemption.
    readOnly: false,
    grantKey,
    outsideWrite: cwdOpts ? ghOutsideWrite(args, cwdOpts.cwdAbs, cwdOpts.projectRoot, cwdOpts.allowedRoots) : false,
    runsProjectCode: false,
  };
}

type CheckOk = ResolvedTarget & { inProjectRoot: boolean; matchedRootReal: string; autoRoot?: string };

function resolveCwd(
  projectRoot: string,
  cwdInput: unknown,
  allowedRoots?: readonly string[],
  autoTier?: boolean,
): { ok: true; cwdAbs: string; inProjectRoot: boolean; matchedRootReal: string; autoRoot?: string } | { ok: false; reason: string } {
  const rootReal = rootRealOf(projectRoot) ?? resolve(projectRoot);
  if (cwdInput === undefined) {
    return { ok: true, cwdAbs: rootReal, inProjectRoot: true, matchedRootReal: rootReal };
  }
  if (typeof cwdInput !== "string" || cwdInput.length === 0) {
    return { ok: false, reason: "cwd must be a non-empty string" };
  }
  const r = resolveInAllowedRoots(projectRoot, allowedRoots ?? [], cwdInput, autoTier === true ? { autoTier: true } : undefined);
  if (r.status === "escape") return { ok: false, reason: `cwd escapes allowed roots: ${cwdInput}` };
  if (r.status === "unreadable") return { ok: false, reason: `cwd unreachable: ${cwdInput} (${r.detail})` };
  if (r.status === "missing") return { ok: false, reason: `cwd does not exist: ${cwdInput}` };
  try {
    if (!statSync(r.abs).isDirectory()) return { ok: false, reason: `cwd is not a directory: ${cwdInput}` };
  } catch {
    return { ok: false, reason: `cwd does not exist: ${cwdInput}` };
  }
  return { ok: true, cwdAbs: r.abs, inProjectRoot: r.inProjectRoot, matchedRootReal: r.matchedRootReal, ...(r.autoRoot ? { autoRoot: r.autoRoot } : {}) };
}

function resolveGhCommand(
  projectRoot: string,
): { ok: true; file: string; prefixArgs: string[] } | { ok: false; reason: string } {
  const res = resolveExecutable("gh", { projectRoot, env: process.env });
  if (res.kind === "refused") return { ok: false, reason: res.reason };
  if (res.kind === "node-shim") {
    const nodeBin = resolveNodeBin(projectRoot, process.env);
    if (!nodeBin.ok) return { ok: false, reason: nodeBin.reason };
    return { ok: true, file: nodeBin.file, prefixArgs: [res.script] };
  }
  return { ok: true, file: res.path, prefixArgs: [] };
}

function checkGh(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean },
): CheckOk | { reason: string } {
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const rec = args as Record<string, unknown>;
  const cwdRes = resolveCwd(projectRoot, rec.cwd, opts?.allowedRoots, opts?.autoTier);
  if (!cwdRes.ok) return { reason: cwdRes.reason };
  const binRes = resolveGhCommand(projectRoot);
  if (!binRes.ok) return { reason: binRes.reason };
  const rawList = (rec as { args?: unknown }).args;
  const argList = Array.isArray(rawList) ? rawList.filter((a): a is string => typeof a === "string") : [];
  const operands = collectGhFileOperands(argList);
  const selfConfigWrite = operands.writes.some((w) => isGhSelfConfigWriteTarget(w, cwdRes.cwdAbs, opts?.harnessRoot));
  const screened = screenGhOperands(
    [...operands.reads, ...operands.writes.filter((w) => !isGhSelfConfigWriteTarget(w, cwdRes.cwdAbs, opts?.harnessRoot))],
    cwdRes.cwdAbs,
    projectRoot,
    opts?.allowedRoots ?? [],
    opts?.stateDir,
    opts?.harnessRoot,
    opts?.autoTier,
  );
  if (screened) return { reason: screened };
  if (selfConfigWrite) {
    return {
      abs: cwdRes.cwdAbs,
      size: 0,
      exists: true,
      inProjectRoot: cwdRes.inProjectRoot,
      matchedRootReal: cwdRes.matchedRootReal,
      ...(cwdRes.autoRoot ? { autoRoot: cwdRes.autoRoot } : {}),
      effectiveEffectClass: "self_config" as const,
    };
  }
  return {
    abs: cwdRes.cwdAbs,
    size: 0,
    exists: true,
    inProjectRoot: cwdRes.inProjectRoot,
    matchedRootReal: cwdRes.matchedRootReal,
    ...(cwdRes.autoRoot ? { autoRoot: cwdRes.autoRoot } : {}),
  };
}

async function runGh(args: unknown, ctx: ToolContext): Promise<GhResult> {
  const parsed = ghInputSchema.parse(args);
  const cwdRes = resolveCwd(ctx.projectRoot, parsed.cwd, ctx.allowedRoots);
  if (!cwdRes.ok) throw new Error(cwdRes.reason);
  const binRes = resolveGhCommand(ctx.projectRoot);
  if (!binRes.ok) throw new Error(binRes.reason);

  const timeoutMs = (parsed.timeoutSeconds ?? 60) * 1000;
  const env = { ...childEnv(ctx.projectRoot), GH_PROMPT_DISABLED: "1" };
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let keptBytes = 0;
  const append = (chunk: Buffer) => {
    totalBytes += chunk.length;
    const limit = RAW_OUTPUT_CAP + secretBoundaryLookahead();
    if (keptBytes >= limit) return;
    const room = limit - keptBytes;
    chunks.push(room >= chunk.length ? chunk : chunk.subarray(0, room));
    keptBytes += Math.min(room, chunk.length);
  };

  let timedOut = false;
  const child = spawn(binRes.file, [...binRes.prefixArgs, ...parsed.args], {
    cwd: cwdRes.cwdAbs,
    env,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

  const killChild = async () => {
    if (child.pid !== undefined) {
      await killProcessTree([child.pid]);
    }
    try {
      child.stdout?.destroy();
    } catch {}
    try {
      child.stderr?.destroy();
    } catch {}
  };

  let spawnError: unknown = null;
  const done = new Promise<number | null>((resolveDone) => {
    child.once("error", (err) => {
      spawnError = err;
      resolveDone(null);
    });
    child.once("close", (code) => resolveDone(code));
  });

  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  child.stdout?.on("error", () => undefined);
  child.stderr?.on("error", () => undefined);

  const timer = setTimeout(() => {
    timedOut = true;
    void killChild();
  }, timeoutMs);

  let exitCode: number | null;
  try {
    exitCode = await done;
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) {
    await killChild();
  }
  if (spawnError !== null && !timedOut) {
    throw spawnError instanceof Error ? spawnError : new Error(String(spawnError));
  }

  const output = renderCapturedBounded(Buffer.concat(chunks));
  const truncated = totalBytes > RAW_OUTPUT_CAP;
  if (timedOut) {
    return { exitCode: null, output, truncated, timedOut: true };
  }
  return { exitCode, output, truncated };
}

export const ghTool: ToolDef = {
  name: "gh",
  version: "1.0.0",
  description: "Run the GitHub CLI (gh) with structured arguments without a shell.",
  inputSchema: ghInputSchema,
  schemaVersion: 1,
  tier: "network",
  effectClass: "network_call",
  classify: (args, ctx) => {
    const list = Array.isArray((args as { args?: unknown } | null)?.args) ? ((args as { args: string[] }).args) : [];
    return classifyGh(
      list,
      ctx
        ? {
            cwdAbs: ctx.abs ?? ctx.projectRoot,
            projectRoot: ctx.projectRoot,
            allowedRoots: ctx.allowedRoots ?? [],
            harnessRoot: ctx.harnessRoot,
          }
        : undefined,
    );
  },
  classifyRange: ["network_call", "external_service", "self_config"],
  taintsOutput: true,
  validate: deriveValidate(ghInputSchema, (args, projectRoot) => {
    const r = checkGh(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkGh(args, projectRoot, opts),
  maxRunMs: (args) => {
    const t = (args as Record<string, unknown> | null)?.["timeoutSeconds"];
    return (typeof t === "number" ? t : 60) * 1000;
  },
  run: (args, ctx) => runGh(args, ctx),
  fold: (result, maxChars) => foldRunCmd(result, maxChars),
};
