import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  containedIn,
  EFFECT_CLASS_RANK,
  rootRealOf,
  type Classification,
  type EffectClass,
} from "../contracts.ts";
import { parseCommand } from "./parse.ts";
import { classifyStage, exeBaseOf, grantArity, writesOutput } from "./table.ts";
import { isVercelExe, vercelGrantKey, vercelOutsideWritePaths } from "./vercel.ts";

export interface RunCmdClassifyContext {
  projectRoot: string;
  cwd?: string;
}

const WRITE_FLAGS = new Set([
  "-o",
  "--output",
  "--out",
  "--out-file",
  "--outDir",
  "--outdir",
  "--target-dir",
  "--prefix",
]);

function rootOf(projectRoot: string): string {
  return rootRealOf(projectRoot) ?? resolve(projectRoot);
}

function resolveAgainst(projectRoot: string, cwd: string | undefined, p: string): string {
  const base = cwd === undefined ? projectRoot : isAbsolute(cwd) ? cwd : resolve(projectRoot, cwd);
  return isAbsolute(p) ? p : resolve(base, p);
}

function isOutsideRoot(projectRoot: string, abs: string): boolean {
  const rootReal = rootOf(projectRoot);
  let target = abs;
  try {
    target = realpathSync.native(abs);
  } catch {
    target = abs;
  }
  return !containedIn(rootReal, target);
}

function flagValue(flag: string, argv: string[], i: number): string | undefined {
  if (WRITE_FLAGS.has(flag)) return argv[i + 1];
  if (flag.startsWith("--")) {
    const eq = flag.indexOf("=");
    if (eq > 0 && WRITE_FLAGS.has(flag.slice(0, eq))) return flag.slice(eq + 1);
  }
  return undefined;
}

function stageOutsideWrite(
  projectRoot: string,
  cwd: string | undefined,
  exeBase: string,
  argv: string[],
): boolean {
  if (isVercelExe(exeBase)) {
    for (const v of vercelOutsideWritePaths(exeBase, argv.slice(1))) {
      if (isOutsideRoot(projectRoot, resolveAgainst(projectRoot, cwd, v))) return true;
    }
  }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (exeBase === "git" && (a === "-C" || a === "--git-dir" || a === "--work-tree")) {
      const v = argv[i + 1];
      if (v !== undefined && isOutsideRoot(projectRoot, resolveAgainst(projectRoot, cwd, v))) return true;
      continue;
    }
    if (exeBase === "git" && (a.startsWith("--git-dir=") || a.startsWith("--work-tree="))) {
      const v = a.slice(a.indexOf("=") + 1);
      if (v.length > 0 && isOutsideRoot(projectRoot, resolveAgainst(projectRoot, cwd, v))) return true;
      continue;
    }
    let v: string | undefined;
    if (exeBase === "tar" && a === "-C") v = argv[i + 1];
    else if (exeBase === "tar" && a === "--file") v = argv[i + 1];
    else if (exeBase === "tar" && a.startsWith("--file=")) v = a.slice("--file=".length);
    else if (exeBase === "tar" && /^-[a-zA-Z]+$/.test(a) && a.includes("f")) v = argv[i + 1];
    else if (a === "-o" && !writesOutput(exeBase, a)) v = undefined;
    else v = flagValue(a, argv, i);
    if (v !== undefined && v.length > 0 && isOutsideRoot(projectRoot, resolveAgainst(projectRoot, cwd, v))) {
      return true;
    }
  }
  return false;
}

export function classifyCommand(text: string, ctx: RunCmdClassifyContext): Classification {
  const cwd = typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : undefined;
  const cwdOutside = cwd !== undefined && isOutsideRoot(ctx.projectRoot, resolveAgainst(ctx.projectRoot, undefined, cwd));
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
  let runsProjectCode = false;
  let strictest = parsed.chain.stages[0]!.argv;
  for (const stage of parsed.chain.stages) {
    const sc = classifyStage(stage.argv);
    if (EFFECT_CLASS_RANK[sc.effectClass] > EFFECT_CLASS_RANK[effectClass]) {
      effectClass = sc.effectClass;
      strictest = stage.argv;
    }
    readOnly = readOnly && sc.readOnly;
    runsProjectCode = runsProjectCode || sc.runsProjectCode;
    if (stageOutsideWrite(ctx.projectRoot, cwd, exeBaseOf(stage.argv[0]!), stage.argv)) {
      outsideWrite = true;
    }
  }
  const strictestExe = exeBaseOf(strictest[0]!);
  const grantKey = isVercelExe(strictestExe)
    ? vercelGrantKey(strictestExe, strictest.slice(1))
    : `run_cmd:${strictest.slice(0, grantArity(strictestExe)).join(" ")}`;
  return {
    effectClass,
    readOnly,
    grantKey,
    outsideWrite,
    runsProjectCode,
  };
}
