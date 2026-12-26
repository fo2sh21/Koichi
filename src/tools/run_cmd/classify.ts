import { realpathSync } from "node:fs";
import { unscrubHomeDir } from "../home-path.ts";
import { isAbsolute, resolve } from "node:path";
import {
  containedIn,
  EFFECT_CLASS_RANK,
  rootRealOf,
  type Classification,
  type EffectClass,
} from "../contracts.ts";
import { inExtraRoot } from "../paths.ts";
import { isDotGitWritePath, isSelfConfigWritePath, mapMsysWinPath } from "../path-policy.ts";
import { stageReadPathOperands } from "./operands.ts";
import { parseCommand } from "./parse.ts";
import { isHarnessCli } from "./channel-deny.ts";
import { outwardEffects } from "./outward-effects.ts";
import { unparsedPathArgs } from "./outside-args.ts";
import { classifyStage, exeBaseOf, grantArity } from "./table.ts";
import { isVercelExe, vercelGrantKey, vercelOutsideWritePaths } from "./vercel.ts";
import { runCmdWriteTargetDetails } from "./write-targets.ts";
import { gateWriteTargets } from "./write-programs.ts";

export interface RunCmdClassifyContext {
  projectRoot: string;
  cwd?: string;
  extraRoots?: readonly string[];
  harnessRoot?: string;
}

function rootOf(projectRoot: string): string {
  return rootRealOf(projectRoot) ?? resolve(projectRoot);
}

function resolveAgainst(projectRoot: string, cwd: string | undefined, p: string): string {
  const mapped = mapMsysWinPath(p);
  const base = cwd === undefined ? projectRoot : isAbsolute(cwd) ? cwd : resolve(projectRoot, cwd);
  return isAbsolute(mapped) ? resolve(mapped) : resolve(base, mapped);
}

function isOutsideRoot(
  projectRoot: string,
  abs: string,
  extraRoots?: readonly string[],
  rootReal?: string,
  memo?: Map<string, boolean>,
): boolean {
  const cached = memo?.get(abs);
  if (cached !== undefined) return cached;
  const rootRealAbs = rootReal ?? rootOf(projectRoot);
  let target = abs;
  try {
    target = realpathSync.native(abs);
  } catch {
    target = abs;
  }
  const result = !containedIn(rootRealAbs, target) && !inExtraRoot(abs, extraRoots);
  memo?.set(abs, result);
  return result;
}

function stageOutsideWrite(
  projectRoot: string,
  cwd: string | undefined,
  exeBase: string,
  argv: string[],
  extraRoots?: readonly string[],
  rootReal?: string,
  memo?: Map<string, boolean>,
): boolean {
  const seen = new Set<string>();
  const outside = (t: string): boolean => {
    if (t.length === 0 || seen.has(t)) return false;
    seen.add(t);
    return isOutsideRoot(projectRoot, resolveAgainst(projectRoot, cwd, t), extraRoots, rootReal, memo);
  };
  if (isVercelExe(exeBase)) {
    for (const v of vercelOutsideWritePaths(exeBase, argv.slice(1))) {
      if (outside(v)) return true;
    }
  }
  for (const t of gateWriteTargets(exeBase, argv)) {
    if (outside(t)) return true;
  }
  for (const t of stageReadPathOperands(exeBase, argv)) {
    if (outside(t)) return true;
  }
  return false;
}

const HARNESS_BISECT = { effectClass: "opaque" as EffectClass, readOnly: false, runsProjectCode: true };

export function classifyCommand(text: string, ctx: RunCmdClassifyContext): Classification {
  const cwd = typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? mapMsysWinPath(unscrubHomeDir(ctx.cwd)) : undefined;
  const cwdOutside = cwd !== undefined && isOutsideRoot(ctx.projectRoot, resolveAgainst(ctx.projectRoot, undefined, cwd), ctx.extraRoots);
  const parsed = parseCommand(text);
  if (!parsed.ok) {
    const first = text.trim().split(/\s+/, 1)[0] ?? "";
    return {
      effectClass: "opaque",
      readOnly: false,
      grantKey: first.length > 0 ? `run_cmd:${first}` : "run_cmd",
      outsideWrite: cwdOutside,
      runsProjectCode: false,
    };
  }
  let effectClass: EffectClass = "process_spawn";
  let readOnly = true;
  let outsideWrite = cwdOutside;
  let outsideUnclear = false;
  let runsProjectCode = false;
  let strictest = parsed.chain.stages[0]!.argv;
  const outward = new Set<EffectClass>();
  const rootReal = rootOf(ctx.projectRoot);
  const outsideMemo = new Map<string, boolean>();
  for (const stage of parsed.chain.stages) {
    const sc = isHarnessCli(stage.argv) && stage.argv.includes("bisect") ? HARNESS_BISECT : classifyStage(stage.argv);
    if (EFFECT_CLASS_RANK[sc.effectClass] > EFFECT_CLASS_RANK[effectClass]) {
      effectClass = sc.effectClass;
      strictest = stage.argv;
    }
    for (const effect of outwardEffects(stage.argv)) outward.add(effect);
    readOnly = readOnly && sc.readOnly;
    runsProjectCode = runsProjectCode || sc.runsProjectCode;
    if (stageOutsideWrite(ctx.projectRoot, cwd, exeBaseOf(stage.argv[0]!), stage.argv, ctx.extraRoots, rootReal, outsideMemo)) {
      outsideWrite = true;
    } else if (!sc.readOnly) {
      outsideUnclear ||= unparsedPathArgs(exeBaseOf(stage.argv[0]!), stage.argv).some((p) =>
        isOutsideRoot(ctx.projectRoot, resolveAgainst(ctx.projectRoot, cwd, p), ctx.extraRoots, rootReal, outsideMemo));
    }
  }
  const strictestExe = exeBaseOf(strictest[0]!);
  const grantKey = isVercelExe(strictestExe)
    ? vercelGrantKey(strictestExe, strictest.slice(1))
    : `run_cmd:${strictest.slice(0, grantArity(strictestExe)).join(" ")}`;
  const wrappedSelfConfig =
    effectClass === "opaque" &&
    runCmdWriteTargetDetails({ command: text, ...(cwd !== undefined ? { cwd } : {}) }, ctx.projectRoot).some((target) =>
      [target.path, ...(target.folderTarget === undefined ? [] : [target.folderTarget])].some(
        (path) => isSelfConfigWritePath(path, ctx.harnessRoot) || isDotGitWritePath(path),
      ),
    );
  outward.delete(effectClass);
  if (wrappedSelfConfig) {
    effectClass = "self_config";
    outward.delete("self_config");
    outward.add("opaque");
  }
  return {
    effectClass,
    readOnly,
    grantKey,
    outsideWrite: outsideWrite || outsideUnclear,
    ...(outsideUnclear && !outsideWrite ? { outsideUnclear: true as const } : {}),
    ...(outward.size > 0 ? { alsoEffects: [...outward] } : {}),
    ...(outsideWrite && readOnly && effectClass === "process_spawn" ? { outsideReadOnly: true as const } : {}),
    runsProjectCode,
  };
}
