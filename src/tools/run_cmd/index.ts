import { statSync } from "node:fs";
import { gitDestroysWork } from "./git-destructive.ts";
import { commandTaintsOutput, wrappedArgvs } from "./git-write-unwrap.ts";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod";
import {
  containedIn,
  deriveValidate,
  isCriticalDeniedPath,
  isDotGitWritePath,
  isFilesystemRootReal,
  isPolicyWritePath,
  isSecretPath,
  isSelfConfigWritePath,
  resolveInAllowedRoots,
  rootRealOf,
  type ResolvedTarget,
  type ToolDef,
} from "../contracts.ts";
import { isSecretAncestorPath, isWin32MsysCriticalPath, mapMsysWinPath } from "../path-policy.ts";
import { readBackground, startBackground, stopBackground } from "./background.ts";
import { channelDenyReason } from "./channel-deny.ts";
import { keystoreRawDenyReason } from "./keystore-deny.ts";
import { classifyCommand } from "./classify.ts";
import { stageWriteTargets } from "./stage-write-targets.ts";
import { runCmdWriteTargetDetails, walkCommandArgvs } from "./write-targets.ts";
import { gateWriteTargets } from "./write-programs.ts";
import { foldCommandOutput, runRunCmd } from "./exec.ts";
import { DEFAULT_STALL_SECONDS, DEFAULT_TIMEOUT_SECONDS, MAX_LIMIT_SECONDS } from "./limits.ts";
import { isWinSlashSwitch, recursiveWalkTargets, resolveOperandAbs, stageOperandCandidates } from "./operands.ts";
import { parseCommand } from "./parse.ts";
import { resolveExecutable } from "./resolve-exe.ts";
import { exeBaseOf, GIT_VALUED_GLOBALS, gitSubcommand, isGitConfigRead } from "./table.ts";

const GIT_REF_WRITERS = new Set([
  "update-ref",
  "symbolic-ref",
  "replace",
  "notes",
  "gc",
  "prune",
  "filter-branch",
]);

function gitWritesRefs(argv: readonly string[]): boolean {
  if (argv.length === 0 || exeBaseOf(argv[0]!) !== "git") return false;
  const sub = gitSubcommand([...argv].slice(1));
  if (sub.length === 0) return false;
  if (GIT_REF_WRITERS.has(sub[0]!)) return true;
  return sub[0] === "config" && !isGitConfigRead(sub);
}
function gitConfigOverrideReason(argv: readonly string[]): string | null {
  if (argv.length === 0 || exeBaseOf(argv[0]!) !== "git") return null;
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") return null;
    if (a === "-c" || (a.startsWith("-c") && a.length > 2) || a === "--config-env" || a.startsWith("--config-env=")) {
      return "git -c and --config-env overrides are not allowed in run_cmd; ask the user instead";
    }
    if (GIT_VALUED_GLOBALS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    return null;
  }
  return null;
}

// --exec hides a command from every other check here, and --interactive waits for an editor nobody can use.
function rebaseRunsHiddenCommand(args: readonly string[]): boolean {
  return args.some((a) => /^-[^-XsCS]*[xi]/.test(a) || /^--(ex|in|ed)/.test(a));
}

function deniedGitWriteReason(argv: readonly string[]): string | null {
  if (argv.length === 0 || exeBaseOf(argv[0]!) !== "git") return null;
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") return null;
    if (GIT_VALUED_GLOBALS.has(a)) {
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    if (a === "commit") return "git commit is denied in run_cmd; use the git_commit tool instead";
    if (a === "rebase" && rebaseRunsHiddenCommand(argv.slice(i + 1))) {
      return "git rebase --exec and --interactive are denied in run_cmd; rebase without them and run the command as its own step";
    }
    return null;
  }
  return null;
}

export const runCmdInputSchema = z.strictObject({
  command: z.string().min(1).max(8000).optional(),
  background: z.enum(["run", "detached"]).optional(),
  readHandle: z.string().min(1).max(256).optional(),
  tail: z.number().int().positive().max(65536).optional(),
  stopHandle: z.string().min(1).max(256).optional(),
  cwd: z.string().optional(),
  timeoutSeconds: z.number().int().positive().max(MAX_LIMIT_SECONDS).optional(),
  stallSeconds: z.number().int().positive().max(MAX_LIMIT_SECONDS).optional(),
});

export type RunCmdArgs = {
  command?: string;
  background?: "run" | "detached";
  readHandle?: string;
  tail?: number;
  stopHandle?: string;
  cwd?: string;
  timeoutSeconds?: number;
  stallSeconds?: number;
};

type CheckOk = ResolvedTarget & { inProjectRoot: boolean; matchedRootReal: string; autoRoot?: string };

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function selfConfigWriteTargets(args: unknown, projectRoot: string, cwdAbs?: string): string[] {
  const rec = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const input = cwdAbs === undefined ? args : { ...rec, cwd: cwdAbs };
  return runCmdWriteTargetDetails(input, projectRoot).flatMap((target) =>
    target.folderTarget === undefined ? [target.path] : [target.path, target.folderTarget],
  );
}

function checkRunCmd(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean },
): CheckOk | { reason: string } {
  const rootReal = rootRealOf(projectRoot) ?? resolve(projectRoot);
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const rec = args as Record<string, unknown>;
  const secretPathMemo = new Map<string, boolean>();
  const secretAncestorMemo = new Map<string, boolean>();
  const policyWriteMemo = new Map<string, boolean>();
  const selfConfigWriteMemo = new Map<string, boolean>();
  const dotGitWriteMemo = new Map<string, boolean>();
  const canonicalMemo = new Map<string, string>();
  const memoSecretPath = (abs: string): boolean => {
    let hit = secretPathMemo.get(abs);
    if (hit === undefined) {
      hit = isSecretPath(abs, opts?.stateDir, canonicalMemo);
      secretPathMemo.set(abs, hit);
    }
    return hit;
  };
  const memoSecretAncestor = (abs: string): boolean => {
    let hit = secretAncestorMemo.get(abs);
    if (hit === undefined) {
      hit = isSecretAncestorPath(abs, { stateDir: opts?.stateDir, projectRoot }, canonicalMemo);
      secretAncestorMemo.set(abs, hit);
    }
    return hit;
  };
  const memoPolicyWrite = (abs: string): boolean => {
    let hit = policyWriteMemo.get(abs);
    if (hit === undefined) {
      hit = isPolicyWritePath(abs, projectRoot, canonicalMemo, opts?.stateDir);
      policyWriteMemo.set(abs, hit);
    }
    return hit;
  };
  const memoSelfConfigWrite = (abs: string): boolean => {
    let hit = selfConfigWriteMemo.get(abs);
    if (hit === undefined) {
      hit = isSelfConfigWritePath(abs, opts?.harnessRoot, canonicalMemo);
      selfConfigWriteMemo.set(abs, hit);
    }
    return hit;
  };
  const memoDotGitWrite = (abs: string): boolean => {
    let hit = dotGitWriteMemo.get(abs);
    if (hit === undefined) {
      hit = isDotGitWritePath(abs, canonicalMemo);
      dotGitWriteMemo.set(abs, hit);
    }
    return hit;
  };
  const hasCommand = typeof rec.command === "string" && rec.command.length > 0;
  const hasRead = typeof rec.readHandle === "string" && rec.readHandle.length > 0;
  const hasStop = typeof rec.stopHandle === "string" && rec.stopHandle.length > 0;
  const forms = (hasCommand ? 1 : 0) + (hasRead ? 1 : 0) + (hasStop ? 1 : 0);
  if (forms > 1) return { reason: "exactly one of command, readHandle, stopHandle is required" };
  if (rec.tail !== undefined && !hasRead) return { reason: "tail requires readHandle" };
  if (forms === 0) return { reason: "command must be a non-empty string" };
  if (hasRead || hasStop) {
    if (rec.background !== undefined) return { reason: "background requires command" };
    if (rec.tail !== undefined && !hasRead) return { reason: "tail requires readHandle" };
    if (typeof rec.tail !== "number" && rec.tail !== undefined) {
      return { reason: "tail must be a positive integer" };
    }
    return { abs: rootReal, size: 0, exists: true, inProjectRoot: true, matchedRootReal: rootReal };
  }
  if (rec.tail !== undefined) return { reason: "tail requires readHandle" };
  let cwdAbs = rootReal;
  let cwdAutoRoot: string | undefined;
  if (rec.cwd !== undefined) {
    if (typeof rec.cwd !== "string" || rec.cwd.length === 0) return { reason: "cwd must be a non-empty string" };
    if (isWin32MsysCriticalPath(rec.cwd)) return { reason: `critical OS/user path denied: ${rec.cwd}` };
    const cwdMapped = mapMsysWinPath(rec.cwd);
    const r = resolveInAllowedRoots(projectRoot, opts?.allowedRoots ?? [], cwdMapped, opts?.autoTier === true ? { autoTier: true } : undefined);
    if (r.status === "escape" || r.status === "unreadable") {
      return { reason: `cwd escapes allowed roots: ${rec.cwd}` };
    }
    cwdAbs = r.status === "ok" ? r.abs : r.candidateAbs;
    if (r.autoRoot) cwdAutoRoot = r.autoRoot;
    if (isCriticalDeniedPath(cwdAbs)) return { reason: `critical OS/user path denied: ${cwdAbs}` };
    if (!containedIn(rootReal, cwdAbs) && memoSecretPath(cwdAbs)) {
      return { reason: "secret path refused" };
    }
  }
  const parsed = parseCommand(rec.command as string);
  const base = { inProjectRoot: containedIn(rootReal, cwdAbs), matchedRootReal: cwdAutoRoot ?? rootReal, ...(cwdAutoRoot ? { autoRoot: cwdAutoRoot } : {}) };
  if (!parsed.ok) {
    const rawKeystoreDeny = keystoreRawDenyReason(rec.command as string);
    if (rawKeystoreDeny) return { reason: rawKeystoreDeny };
    return { reason: `cannot run an unparseable command: ${parsed.reason}` };
  }
  let selfConfig = false;
  let selfConfigFromWrap = false;
  let irreversible = false;
  for (const stage of parsed.chain.stages) {
    if (gitDestroysWork(stage.argv, cwdAbs)) irreversible = true;
    const gitConfigDeny = gitConfigOverrideReason(stage.argv);
    if (gitConfigDeny) return { reason: gitConfigDeny };
    const gitDeny = deniedGitWriteReason(stage.argv);
    if (gitDeny) return { reason: gitDeny };
    for (const inner of wrappedArgvs(stage.argv)) {
      const innerDeny = gitConfigOverrideReason(inner) ?? deniedGitWriteReason(inner);
      if (innerDeny) return { reason: innerDeny };
      if (gitDestroysWork(inner, cwdAbs)) irreversible = true;
    }
    const channelDeny = channelDenyReason(stage.argv, { stateDir: opts?.stateDir, cwdAbs });
    if (channelDeny) return { reason: channelDeny };
    const res = resolveExecutable(stage.argv[0]!, { projectRoot, env: process.env });
    if (res.kind === "refused") return { reason: res.reason };
    const exeBase = exeBaseOf(stage.argv[0]!);
    const walkTargets = recursiveWalkTargets(exeBase, stage.argv);
    if (walkTargets) {
      for (const t of uniqueStrings(walkTargets)) {
        if (t.length === 0) continue;
        const resolved = resolveOperandAbs(t, cwdAbs);
        if (resolved.criticalMsys) return { reason: `critical OS/user path denied: ${t}` };
        if (t === "/" || t === "\\" || isFilesystemRootReal(resolved.abs)) {
          return { reason: `recursive search over filesystem root refused: ${t}` };
        }
        if (memoSecretPath(resolved.abs)) return { reason: "secret path refused" };
        if (isCriticalDeniedPath(resolved.abs)) return { reason: `critical OS/user path denied: ${resolved.abs}` };
        if (memoSecretAncestor(resolved.abs)) {
          return { reason: `recursive search over ancestor of secret/state path refused: ${t}` };
        }
      }
    }
    const writeTargets = gateWriteTargets(exeBase, stage.argv);
    const seen = new Set<string>();
    const seenAbs = new Set<string>();
    const writeAbs = new Set<string>();
    // Only these programs may reach the policy-file ask; in-place edits of a policy file stay refused below.
    for (const t of stageWriteTargets(exeBase, stage.argv)) {
      if (t.length === 0) continue;
      const resolved = resolveOperandAbs(t, cwdAbs);
      if (resolved.criticalMsys) return { reason: `critical OS/user path denied: ${t}` };
      writeAbs.add(resolved.abs);
    }
    const candidates = [...stageOperandCandidates(exeBase, stage.argv), ...writeTargets];
    for (const c of candidates) {
      if (c.length === 0 || seen.has(c)) continue;
      seen.add(c);
      if (isWin32MsysCriticalPath(c)) return { reason: `critical OS/user path denied: ${c}` };
      if (isWinSlashSwitch(exeBase, c)) continue;
      const resolved = resolveOperandAbs(c, cwdAbs);
      if (resolved.criticalMsys) return { reason: `critical OS/user path denied: ${c}` };
      const abs = resolved.abs;
      if (seenAbs.has(abs)) continue;
      seenAbs.add(abs);
      if (memoSecretPath(abs) && !(writeAbs.has(abs) && memoPolicyWrite(abs))) {
        return { reason: "secret path refused" };
      }
      if (isCriticalDeniedPath(abs)) return { reason: `critical OS/user path denied: ${abs}` };
    }
    if (!selfConfig) {
      if (gitWritesRefs(stage.argv)) {
        selfConfig = true;
      } else {
        for (const t of writeTargets) {
          if (t.length === 0) continue;
          const abs = isAbsolute(t) ? t : resolve(cwdAbs, t);
          if (memoSelfConfigWrite(abs) || memoDotGitWrite(abs)) {
            selfConfig = true;
            break;
          }
        }
      }
    }
    const seenInner = new Set<string>();
    let innerDeny: string | null = null;
    walkCommandArgvs(stage.argv, cwdAbs, (innerArgv, innerCwd) => {
      if (innerDeny !== null) return;
      const key = `${innerCwd ?? ""}\0${JSON.stringify(innerArgv)}`;
      if (seenInner.has(key)) return;
      seenInner.add(key);
      const base = innerCwd ?? cwdAbs;
      const exe = exeBaseOf(innerArgv[0] ?? "");
      if (exe.length === 0) return;
      const innerWriteAbs = new Set<string>();
      for (const t of [...gateWriteTargets(exe, innerArgv as string[]), ...stageWriteTargets(exe, innerArgv as string[])]) {
        if (t.length === 0 || isWinSlashSwitch(exe, t)) continue;
        const resolved = resolveOperandAbs(t, base);
        if (!resolved.criticalMsys) innerWriteAbs.add(resolved.abs);
      }
      const innerCandidates = [...stageOperandCandidates(exe, innerArgv), ...gateWriteTargets(exe, innerArgv as string[])];
      for (const c of innerCandidates) {
        if (c.length === 0 || isWinSlashSwitch(exe, c)) continue;
        const resolved = resolveOperandAbs(c, base);
        if (resolved.criticalMsys) continue;
        if (memoSecretPath(resolved.abs) && !(innerWriteAbs.has(resolved.abs) && memoPolicyWrite(resolved.abs))) {
          innerDeny = "secret path refused";
          return;
        }
      }
    });
    if (innerDeny !== null) return { reason: innerDeny };
  }
  if (!selfConfig) {
    for (const target of selfConfigWriteTargets(args, projectRoot, cwdAbs)) {
      if (memoSelfConfigWrite(target) || memoDotGitWrite(target)) {
        selfConfig = true;
        selfConfigFromWrap = true;
        break;
      }
    }
  }
  let size = 0;
  let exists = true;
  try {
    size = statSync(cwdAbs).size;
  } catch {
    size = 0;
    exists = false;
  }
  const keepDetachedPersistent = selfConfigFromWrap && rec.background === "detached";
  return {
    abs: cwdAbs,
    size,
    exists,
    ...base,
    ...(selfConfig && !keepDetachedPersistent ? { effectiveEffectClass: "self_config" as const } : {}),
    ...(irreversible ? { reversibility: "irreversible" as const } : {}),
  };
}

export const runCmdTool: ToolDef = {
  name: "run_cmd",
  version: "1.0.0",
  description: `Run a command without a shell; outside writes and publish/push/send ask first. Stops after ${DEFAULT_TIMEOUT_SECONDS}s, or ${DEFAULT_STALL_SECONDS}s with no output; raise timeoutSeconds or stallSeconds if it needs longer.`,
  inputSchema: runCmdInputSchema,
  schemaVersion: 1,
  tier: "spawn",
  effectClass: "process_spawn",
  classify: (args, ctx) => {
    const rec = args as Record<string, unknown>;
    if (typeof rec.readHandle === "string" && rec.readHandle.length > 0) {
      return { effectClass: "process_spawn", readOnly: true, grantKey: "run_cmd:read", outsideWrite: false, runsProjectCode: false };
    }
    if (typeof rec.stopHandle === "string" && rec.stopHandle.length > 0) {
      return { effectClass: "process_spawn", readOnly: false, grantKey: "run_cmd:stop", outsideWrite: false, runsProjectCode: false };
    }
    const command = rec.command as string;
    const cwd = typeof rec.cwd === "string" ? rec.cwd : undefined;
    const baseClassification = classifyCommand(command, {
      projectRoot: ctx.projectRoot,
      cwd,
      ...(ctx.extraProjectRoots ? { extraRoots: ctx.extraProjectRoots } : {}),
      ...(ctx.harnessRoot ? { harnessRoot: ctx.harnessRoot } : {}),
    });
    if (rec.background === "run" || rec.background === "detached") delete baseClassification.outsideReadOnly;
    if (rec.background === "detached") {
      const alsoEffects = new Set(baseClassification.alsoEffects ?? []);
      if (baseClassification.effectClass === "self_config") alsoEffects.add("self_config");
      return {
        ...baseClassification,
        effectClass: "persistent_effect",
        readOnly: false,
        ...(alsoEffects.size > 0 ? { alsoEffects: [...alsoEffects] } : {}),
      };
    }
    if (rec.background === "run") {
      return { ...baseClassification, readOnly: false };
    }
    return baseClassification;
  },
  classifyRange: ["process_spawn", "gui_action", "network_call", "external_service", "opaque", "persistent_effect", "self_config"],
  taintsOutput: (args) => {
    if (typeof args !== "object" || args === null) return false;
    const command = (args as Record<string, unknown>).command;
    return typeof command === "string" && commandTaintsOutput(command);
  },
  checkpointWorkspace: true,
  validate: deriveValidate(runCmdInputSchema, (args, projectRoot) => {
    const r = checkRunCmd(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkRunCmd(args, projectRoot, opts),
  maxRunMs: (args) => {
    const t = (args as Record<string, unknown> | null)?.["timeoutSeconds"];
    return (typeof t === "number" ? t : DEFAULT_TIMEOUT_SECONDS) * 1000;
  },
  run: (args, ctx) => {
    const rec = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
    if (typeof rec.readHandle === "string" && rec.readHandle.length > 0) {
      return Promise.resolve().then(() => readBackground(args, ctx));
    }
    if (typeof rec.stopHandle === "string" && rec.stopHandle.length > 0) {
      return stopBackground(rec.stopHandle, "stopHandle", ctx);
    }
    if (rec.background === "run" || rec.background === "detached") {
      return startBackground(args, ctx);
    }
    return runRunCmd(args, ctx);
  },
  fold: foldCommandOutput,
};
