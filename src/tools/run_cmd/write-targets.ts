import { isAbsolute, resolve } from "node:path";
import { unscrubHomeDir } from "../home-path.ts";
import { mapMsysWinPath } from "../path-policy.ts";
import { parseCommand, type ParsedStage } from "./parse.ts";
import { exeBaseOf } from "./table.ts";
import { shellInlineScript, unwrapDirect } from "./keystore-unwrap.ts";
import { programWriteTargets, unwrapPackageRunner, type RawWriteTarget } from "./write-programs.ts";

const MAX_UNWRAP_DEPTH = 5;

export interface RunCmdWriteTarget {
  path: string;
  wholeTree: boolean;
}

function resolveTarget(base: string, target: string): string {
  const mapped = mapMsysWinPath(unscrubHomeDir(target));
  return isAbsolute(mapped) ? resolve(mapped) : resolve(base, mapped);
}

function changeDir(argv: readonly string[], cwd: string): string | null {
  const exe = exeBaseOf(argv[0] ?? "");
  if (exe !== "cd" && exe !== "pushd") return null;
  let end = false;
  let dir: string | undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (end) {
      if (a.length > 0) dir = a;
      continue;
    }
    if (a === "--") {
      end = true;
      continue;
    }
    if (a === "-" || a === "/d" || a === "/D") continue;
    if (a.startsWith("-") && a.length > 1 && exe === "pushd") continue;
    if (a.startsWith("-") && a.length > 1 && exe === "cd" && /^-[LPe@]+$/.test(a)) continue;
    if (a.length > 0) dir = a;
  }
  if (dir === undefined) return null;
  return resolveTarget(cwd, dir);
}

function addTargets(raws: readonly RawWriteTarget[], cwd: string, out: RunCmdWriteTarget[]): void {
  for (const raw of raws) {
    if (raw.path.length === 0) continue;
    const base = raw.base === undefined ? cwd : resolveTarget(cwd, raw.base);
    out.push({ path: resolveTarget(base, raw.path), wholeTree: raw.wholeTree });
  }
}

function collectStages(
  stages: readonly ParsedStage[],
  cwdIn: string,
  depth: number,
  out: RunCmdWriteTarget[],
): string {
  let cwd = cwdIn;
  for (const stage of stages) {
    cwd = collectArgv(stage.argv, cwd, depth, out);
  }
  return cwd;
}

function collectArgv(argv: readonly string[], cwd: string, depth: number, out: RunCmdWriteTarget[]): string {
  if (argv.length === 0 || depth >= MAX_UNWRAP_DEPTH) return cwd;
  const nextCwd = changeDir(argv, cwd);
  if (nextCwd !== null) return nextCwd;

  const script = shellInlineScript(argv);
  if (script !== null) {
    const parsed = parseCommand(script);
    if (parsed.ok) {
      collectStages(parsed.chain.stages, cwd, depth + 1, out);
    } else {
      collectUnwrapped(argv, cwd, depth, out, argv.some((a) => a.includes("(")));
    }
    return cwd;
  }
  collectUnwrapped(argv, cwd, depth, out, argv.some((a) => a.includes("(")));
  return cwd;
}

function collectUnwrapped(
  argv: readonly string[],
  cwd: string,
  depth: number,
  out: RunCmdWriteTarget[],
  scanStartingCwd: boolean,
): void {
  const inner = unwrapDirect(argv);
  let innerCwd = cwd;
  for (const stage of inner) {
    innerCwd = collectArgv(stage, innerCwd, depth + 1, out);
  }
  if (scanStartingCwd) {
    for (const stage of inner) {
      collectArgv(stage, cwd, depth + 1, out);
    }
  }
  if (inner.length === 0) {
    const viaRunner = unwrapPackageRunner(argv);
    if (viaRunner !== null) {
      const bin = viaRunner[0]!.replace(/(?!^)@[^/@]*$/, "");
      collectArgv([bin, ...viaRunner.slice(1)], cwd, depth + 1, out);
      return;
    }
  }
  addTargets(programWriteTargets(exeBaseOf(argv[0]!), argv), cwd, out);
}

export function runCmdWriteTargetDetails(args: unknown, projectRoot: string): RunCmdWriteTarget[] {
  const rec = (args ?? {}) as Record<string, unknown>;
  if (typeof rec.command !== "string") return [];
  const parsed = parseCommand(rec.command);
  if (!parsed.ok) return [];
  const cwd = typeof rec.cwd === "string" && rec.cwd.length > 0 ? mapMsysWinPath(unscrubHomeDir(rec.cwd)) : undefined;
  const base = cwd === undefined ? resolve(projectRoot) : isAbsolute(cwd) ? resolve(cwd) : resolve(projectRoot, cwd);
  const out: RunCmdWriteTarget[] = [];
  collectStages(parsed.chain.stages, base, 0, out);
  return out;
}
