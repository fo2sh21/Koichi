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
import { mapMsysWinPath } from "../path-policy.ts";
import { stageReadPathOperands } from "./operands.ts";
import { parseCommand } from "./parse.ts";
import { isHarnessCli } from "./channel-deny.ts";
import { outwardEffects } from "./outward-effects.ts";
import { classifyStage, exeBaseOf, gitSubcommand, grantArity, writesOutput } from "./table.ts";
import { isVercelExe, vercelGrantKey, vercelOutsideWritePaths } from "./vercel.ts";

export interface RunCmdClassifyContext {
  projectRoot: string;
  cwd?: string;
  extraRoots?: readonly string[];
}

const WRITE_FLAGS = new Set([
  "-o",
  "-O",
  "--output",
  "--out",
  "--out-file",
  "--outDir",
  "--outdir",
  "--target-dir",
  "--prefix",
  "--output-dir",
]);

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

function flagValue(flag: string, argv: string[], i: number): string | undefined {
  if (WRITE_FLAGS.has(flag)) return argv[i + 1];
  if (flag.startsWith("--")) {
    const eq = flag.indexOf("=");
    if (eq > 0 && WRITE_FLAGS.has(flag.slice(0, eq))) return flag.slice(eq + 1);
  }
  if ((flag.startsWith("-o") || flag.startsWith("-O")) && flag.length > 2 && !flag.startsWith("--")) {
    return flag.slice(2);
  }
  return undefined;
}

function targetDirFlag(argv: string[]): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-t" || a === "--target-directory") {
      const v = argv[i + 1];
      if (v !== undefined) return v;
      return undefined;
    }
    if (a.startsWith("--target-directory=")) return a.slice("--target-directory=".length);
    if (a.length > 2 && a[0] === "-" && a[1] === "t" && a[2] !== "-") return a.slice(2);
  }
  return undefined;
}

function positionalOperands(exeBase: string, argv: string[]): string[] {
  const out: string[] = [];
  let endOfFlags = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (endOfFlags) {
      out.push(a);
      continue;
    }
    if (a === "--") {
      endOfFlags = true;
      continue;
    }
    if (a === "-t" || a === "--target-directory") {
      i++;
      continue;
    }
    if (a.startsWith("--target-directory=")) continue;
    if (a.length > 2 && a[0] === "-" && a[1] === "t" && a[2] !== "-") continue;
    if (a.startsWith("-")) continue;
    if ((exeBase === "robocopy" || exeBase === "xcopy") && a.startsWith("/")) continue;
    out.push(a);
  }
  return out;
}

function findFprintTargets(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-fprint" || a === "-fprint0" || a === "-fls") {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      i++;
    } else if (a === "-fprintf") {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      i += 2;
    }
  }
  return out;
}

export function positionalWriteTargets(exeBase: string, argv: string[]): string[] {
  if (exeBase === "rm" || exeBase === "unlink" || exeBase === "shred" || exeBase === "rmdir") {
    return positionalOperands(exeBase, argv);
  }
  if (exeBase === "touch") {
    return positionalOperands(exeBase, argv);
  }
  if (exeBase === "find") {
    const out = findFprintTargets(argv);
    if (argv.some((a) => a === "-delete")) {
      out.push(...positionalOperands(exeBase, argv));
    }
    return out;
  }
  if (exeBase === "git") return gitDestTargets(argv);
  if (exeBase === "cp" || exeBase === "mv" || exeBase === "install" || exeBase === "ln" || exeBase === "link") {
    const dir = targetDirFlag(argv);
    if (dir !== undefined) return [dir];
    const ops = positionalOperands(exeBase, argv);
    return ops.length > 0 ? [ops[ops.length - 1]!] : [];
  }
  if (exeBase === "rsync") {
    const ops = positionalOperands(exeBase, argv);
    return ops.length > 0 ? [ops[ops.length - 1]!] : [];
  }
  if (exeBase === "robocopy" || exeBase === "xcopy") {
    const ops = positionalOperands(exeBase, argv);
    return ops.length >= 2 ? [ops[1]!] : [];
  }
  if (exeBase === "tee") return positionalOperands(exeBase, argv);
  if (exeBase === "dd") {
    const out: string[] = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (a.startsWith("of=")) out.push(a.slice("of=".length));
    }
    return out;
  }
  return [];
}

const GIT_VALUED_DEST_FLAGS = new Set([
  "-b",
  "-B",
  "--branch",
  "--depth",
  "--origin",
  "-o",
  "--template",
  "--config",
  "-c",
  "-u",
  "--upload-pack",
  "--receive-pack",
  "--name",
  "--reference",
  "--jobs",
  "-j",
]);

function gitPositionals(args: string[]): string[] {
  const out: string[] = [];
  let endOfFlags = false;
  for (let k = 0; k < args.length; k++) {
    const t = args[k]!;
    if (endOfFlags) {
      out.push(t);
      continue;
    }
    if (t === "--") {
      endOfFlags = true;
      continue;
    }
    if (t.startsWith("-")) {
      if (GIT_VALUED_DEST_FLAGS.has(t)) k++;
      continue;
    }
    out.push(t);
  }
  return out;
}

function gitDestTargets(argv: string[]): string[] {
  const sub = gitSubcommand(argv.slice(1));
  if (sub[0] === "clone") {
    const ops = gitPositionals(sub.slice(1));
    return ops.length >= 2 ? [ops[1]!] : [];
  }
  if (sub[0] === "worktree" && sub[1] === "add") {
    const ops = gitPositionals(sub.slice(2));
    return ops.length >= 1 ? [ops[0]!] : [];
  }
  if (sub[0] === "submodule" && sub[1] === "add") {
    const ops = gitPositionals(sub.slice(2));
    return ops.length >= 2 ? [ops[1]!] : [];
  }
  return [];
}

export function flagWriteValues(exeBase: string, argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (exeBase === "git" && (a === "-C" || a === "--git-dir" || a === "--work-tree")) {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      continue;
    }
    if (exeBase === "git" && (a.startsWith("--git-dir=") || a.startsWith("--work-tree="))) {
      out.push(a.slice(a.indexOf("=") + 1));
      continue;
    }
    if (exeBase === "unzip" && a === "-d") {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      continue;
    }
    if (exeBase === "tar" && (a === "-C" || a === "--file" || a === "--directory")) {
      const v = argv[i + 1];
      if (v !== undefined) out.push(v);
      continue;
    }
    if (exeBase === "tar" && (a.startsWith("--file=") || a.startsWith("--directory="))) {
      out.push(a.slice(a.indexOf("=") + 1));
      continue;
    }
    if (exeBase === "tar" && !a.startsWith("--") && /^-[a-zA-Z]+/.test(a)) {
      const m = /^(-[a-zA-Z]*f)(.*)$/.exec(a);
      if (m) {
        const rest = m[2]!;
        if (rest.length > 0) {
          out.push(rest);
        } else {
          const v = argv[i + 1];
          if (v !== undefined) out.push(v);
        }
        continue;
      }
    }
    if (a === "-o" && !writesOutput(exeBase, a)) continue;
    if (a === "-O" && !writesOutput(exeBase, a)) continue;
    const v = flagValue(a, argv, i);
    if (v !== undefined && v.length > 0) out.push(v);
  }
  return out;
}

export function stageWriteTargets(exeBase: string, argv: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of [...flagWriteValues(exeBase, argv), ...positionalWriteTargets(exeBase, argv)]) {
    if (seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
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
  for (const t of stageWriteTargets(exeBase, argv)) {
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
    }
  }
  const strictestExe = exeBaseOf(strictest[0]!);
  const grantKey = isVercelExe(strictestExe)
    ? vercelGrantKey(strictestExe, strictest.slice(1))
    : `run_cmd:${strictest.slice(0, grantArity(strictestExe)).join(" ")}`;
  outward.delete(effectClass);
  return {
    effectClass,
    readOnly,
    grantKey,
    outsideWrite,
    ...(outward.size > 0 ? { alsoEffects: [...outward] } : {}),
    ...(outsideWrite && readOnly && effectClass === "process_spawn" ? { outsideReadOnly: true as const } : {}),
    runsProjectCode,
  };
}
