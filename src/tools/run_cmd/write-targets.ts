import { isAbsolute, resolve } from "node:path";
import { unscrubHomeDir } from "../home-path.ts";
import { mapMsysWinPath } from "../path-policy.ts";
import { parseCommand, type ParsedStage } from "./parse.ts";
import { redirectsAsTee, type ShellKind } from "./shell-redirects.ts";
import { exeBaseOf } from "./table.ts";
import { POWERSHELL_EXES } from "./keystore-tables.ts";
import { POSIX_SHELLS, shellInlineScript, unwrapDirect } from "./keystore-unwrap.ts";
import { ENV_LONG_VALUE_FLAGS, ENV_SHORT_VALUE_FLAGS, MAX_UNWRAP_DEPTH, splitScriptStages, START_SKIP_FLAGS, START_VALUE_FLAGS, WRAPPER_SPECS } from "./unwrap-tables.ts";
import { programWriteTargets, unwrapPackageRunner, type RawWriteTarget } from "./write-programs.ts";

const WRITE_UNWRAP_DEPTH = 5;
const CD_DASH = Symbol("cd-dash");
const SHELL_PREFIX_WORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!"]);

export type ArgvVisitor = (argv: readonly string[], cwd: string | null) => void;

type Cwd = string | null;
type TrackedCwd = Cwd | typeof CD_DASH;

interface WalkSink {
  targets?: RunCmdWriteTarget[];
  onArgv?: ArgvVisitor;
  onDroppedHeredoc?: (text: string) => void;
  maxDepth: number;
  startCwd: Cwd;
}

function stripStagePrefix(argv: readonly string[]): readonly string[] {
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (tok === "{" || SHELL_PREFIX_WORDS.has(tok) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i++;
      continue;
    }
    break;
  }
  return i === 0 ? argv : argv.slice(i);
}

export interface RunCmdWriteTarget {
  path: string;
  wholeTree: boolean;
  folderTarget?: string;
}


const PS_COMMON_VALUE = new Set([
  "erroraction",
  "ea",
  "warningaction",
  "wa",
  "informationaction",
  "infa",
  "errorvariable",
  "ev",
  "warningvariable",
  "wv",
  "informationvariable",
  "iv",
  "outvariable",
  "ov",
  "outbuffer",
  "ob",
  "pipelinevariable",
  "pv",
]);

function separateUnquotedParens(text: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const ch of text) {
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = null;
      continue;
    }
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "(" || ch === ")") {
      out += ` ${ch} `;
      continue;
    }
    out += ch;
  }
  return out;
}

function isUnknownDir(dir: string): boolean {
  return dir.includes("$") || dir.includes("`") || /%[A-Za-z0-9_]+%/.test(dir);
}

function resolveTarget(base: TrackedCwd, target: string): Cwd {
  const mapped = mapMsysWinPath(unscrubHomeDir(target));
  if (isAbsolute(mapped)) return resolve(mapped);
  if (base === null || base === CD_DASH) return null;
  return resolve(base, mapped);
}

function dirTarget(cwd: TrackedCwd, dir: string): Cwd {
  if (isUnknownDir(dir)) return null;
  return resolveTarget(cwd, dir);
}

function setLocationDir(argv: readonly string[], cwd: TrackedCwd): Cwd | undefined {
  let named: string | undefined;
  let positional: string | undefined;
  let stack = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") continue;
    if (a.startsWith("-") && a.length > 1) {
      const body = a.slice(1);
      const colon = body.indexOf(":");
      const name = (colon >= 0 ? body.slice(0, colon) : body).toLowerCase();
      const attached = colon >= 0 ? body.slice(colon + 1) : undefined;
      const isPath =
        name === "path" || name === "literalpath" || (name.length >= 3 && ("path".startsWith(name) || "literalpath".startsWith(name)));
      if (isPath) {
        if (attached !== undefined) named = attached;
        else if (i + 1 < argv.length) named = argv[++i]!;
        else return null;
        continue;
      }
      if (name === "stack") {
        stack = true;
        continue;
      }
      if (PS_COMMON_VALUE.has(name)) {
        if (attached === undefined && i + 1 < argv.length) i++;
        continue;
      }
      continue;
    }
    if (positional === undefined) positional = a;
  }
  if (stack) return null;
  const dir = named ?? positional;
  if (dir === undefined) return undefined;
  return dirTarget(cwd, dir);
}

function changeDir(argv: readonly string[], cwd: TrackedCwd): TrackedCwd | undefined {
  const exe = exeBaseOf(argv[0] ?? "");
  if (exe === "set-location" || exe === "sl" || exe === "chdir") return setLocationDir(argv, cwd);
  if (exe !== "cd" && exe !== "pushd") return undefined;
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
    if (a === "/d" || a === "/D") continue;
    if (a === "-") {
      if (exe === "cd") return CD_DASH;
      continue;
    }
    if (a.startsWith("-") && a.length > 1 && exe === "pushd") continue;
    if (a.startsWith("-") && a.length > 1 && exe === "cd" && /^-[LPe@]+$/.test(a)) continue;
    if (a.length > 0) dir = a;
  }
  if (dir === undefined) return undefined;
  return dirTarget(cwd, dir);
}

function envChangeDir(argv: readonly string[], cwd: TrackedCwd): Cwd | undefined {
  let dir: string | undefined;
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a.startsWith("--")) {
      if (a === "--help" || a === "--version") return undefined;
      if (a === "--chdir") {
        if (i + 1 >= argv.length) return null;
        dir = argv[i + 1];
        i += 2;
        continue;
      }
      if (a.startsWith("--chdir=")) {
        dir = a.slice("--chdir=".length);
        i++;
        continue;
      }
      if (a.includes("=")) {
        i++;
        continue;
      }
      i += ENV_LONG_VALUE_FLAGS.has(a) ? 2 : 1;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      let consumed = false;
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "C") {
          if (j === a.length - 1) {
            if (i + 1 >= argv.length) return null;
            dir = argv[i + 1];
            i += 2;
          } else {
            dir = a.slice(j + 1);
            i++;
          }
          consumed = true;
          break;
        }
        if (ENV_SHORT_VALUE_FLAGS.has(ch)) {
          i += j === a.length - 1 ? 2 : 1;
          consumed = true;
          break;
        }
      }
      if (!consumed) i++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
      i++;
      continue;
    }
    break;
  }
  if (dir === undefined) return undefined;
  if (dir.length === 0) return null;
  return dirTarget(cwd, dir);
}

function sudoChangeDir(argv: readonly string[], cwd: TrackedCwd): Cwd | undefined {
  const spec = WRAPPER_SPECS.sudo;
  let dir: string | undefined;
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a.startsWith("--")) {
      if (a === "--chdir") {
        if (i + 1 >= argv.length) return null;
        dir = argv[i + 1];
        i += 2;
        continue;
      }
      if (a.startsWith("--chdir=")) {
        dir = a.slice("--chdir=".length);
        i++;
        continue;
      }
      if (a.includes("=")) {
        i++;
        continue;
      }
      i += spec?.long.has(a) ? 2 : 1;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      let consumed = false;
      for (let j = 1; j < a.length; j++) {
        const ch = a[j]!;
        if (ch === "D") {
          if (j === a.length - 1) {
            if (i + 1 >= argv.length) return null;
            dir = argv[i + 1];
            i += 2;
          } else {
            dir = a.slice(j + 1);
            i++;
          }
          consumed = true;
          break;
        }
        if (spec?.short.has(ch)) {
          i += j === a.length - 1 ? 2 : 1;
          consumed = true;
          break;
        }
      }
      if (!consumed) i++;
      continue;
    }
    break;
  }
  if (dir === undefined) return undefined;
  if (dir.length === 0) return null;
  return dirTarget(cwd, dir);
}

function startChangeDir(argv: readonly string[], cwd: TrackedCwd): Cwd | undefined {
  let dir: string | undefined;
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    const lower = a.toLowerCase();
    if (!a.startsWith("/") && (a.length === 0 || /\s/.test(a))) {
      i++;
      continue;
    }
    if (lower === "/d") {
      if (i + 1 >= argv.length) return null;
      dir = argv[i + 1];
      i += 2;
      continue;
    }
    if (lower.startsWith("/d") && lower.length > 2) {
      dir = a.slice(2);
      i++;
      continue;
    }
    if (START_SKIP_FLAGS.has(lower)) {
      i++;
      continue;
    }
    if (START_VALUE_FLAGS.has(lower)) {
      i += 2;
      continue;
    }
    if (lower.startsWith("/affinity:") || lower.startsWith("/node:") || lower.startsWith("/machine:")) {
      i++;
      continue;
    }
    break;
  }
  if (dir === undefined) return undefined;
  if (dir.length === 0) return null;
  return dirTarget(cwd, dir);
}

function wrapperChangeDir(argv: readonly string[], cwd: TrackedCwd): Cwd | undefined {
  const exe = exeBaseOf(argv[0] ?? "");
  if (exe === "env") return envChangeDir(argv, cwd);
  if (exe === "sudo") return sudoChangeDir(argv, cwd);
  if (exe === "start") return startChangeDir(argv, cwd);
  return undefined;
}

function addTargets(raws: readonly RawWriteTarget[], cwd: TrackedCwd, out: RunCmdWriteTarget[], startCwd: Cwd): void {
  const effectiveCwd = cwd === CD_DASH ? startCwd : cwd;
  for (const raw of raws) {
    if (raw.path.length === 0) continue;
    const base = raw.base === undefined ? effectiveCwd : resolveTarget(effectiveCwd, raw.base);
    const path = resolveTarget(base, raw.path);
    if (path === null) continue;
    const folderTarget = raw.folderTarget === undefined ? null : resolveTarget(base, raw.folderTarget);
    out.push({ path, wholeTree: raw.wholeTree, ...(folderTarget !== null ? { folderTarget } : {}) });
  }
}

function collectStages(
  stages: readonly ParsedStage[],
  cwdIn: TrackedCwd,
  depth: number,
  sink: WalkSink,
): TrackedCwd {
  let cwd = cwdIn;
  const saved: TrackedCwd[] = [];
  for (const stage of stages) {
    const argv = stage.argv;
    let start = 0;
    let end = argv.length;
    while (start < end && argv[start] === "(") {
      saved.push(cwd);
      start++;
    }
    let closes = 0;
    while (end > start && argv[end - 1] === ")") {
      closes++;
      end--;
    }
    const inner = argv.slice(start, end);
    const opened = inner.filter((x) => x === "(").length - inner.filter((x) => x === ")").length;
    for (let i = 0; i < opened; i++) saved.push(cwd);
    if (start < end) cwd = collectArgv(argv.slice(start, end), cwd, depth, sink);
    for (let i = 0; i < closes && saved.length > 0; i++) cwd = saved.pop()!;
  }
  return cwd;
}

function shellKind(argv: readonly string[]): ShellKind {
  const exe = exeBaseOf(argv[0] ?? "");
  if (POSIX_SHELLS.has(exe)) return "posix";
  if (exe === "cmd") return "cmd";
  if (POWERSHELL_EXES.has(exe)) return "powershell";
  return "other";
}

function collectArgv(rawArgv: readonly string[], cwd: TrackedCwd, depth: number, sink: WalkSink): TrackedCwd {
  if (rawArgv.length === 0 || depth >= sink.maxDepth) return cwd;
  const argv = stripStagePrefix(rawArgv);
  const visibleCwd = cwd === CD_DASH ? null : cwd;
  if (argv !== rawArgv) sink.onArgv?.(rawArgv, visibleCwd);
  if (argv.length === 0) return cwd;
  sink.onArgv?.(argv, visibleCwd);
  const nextCwd = changeDir(argv, cwd);
  if (nextCwd !== undefined) return nextCwd;

  const script = shellInlineScript(argv);
  if (script !== null) {
    const dropped: string[] = [];
    const rewritten = redirectsAsTee(script, shellKind(argv), sink.onDroppedHeredoc ? dropped : undefined);
    for (const block of dropped) sink.onDroppedHeredoc?.(block);
    const parsed = parseCommand(separateUnquotedParens(rewritten));
    if (parsed.ok) {
      collectStages(parsed.chain.stages, cwd, depth + 1, sink);
    } else {
      collectUnwrapped(argv, cwd, depth, sink, argv.some((a) => a.includes("(")));
      if (sink.targets) {
        let fallbackCwd: TrackedCwd = cwd;
        for (const rawStage of splitScriptStages(rewritten)) {
          const stage = stripStagePrefix(rawStage);
          if (stage.length === 0) continue;
          const next = changeDir(stage, fallbackCwd);
          if (next !== undefined) {
            fallbackCwd = next;
            continue;
          }
          addTargets(programWriteTargets(exeBaseOf(stage[0] ?? ""), stage), fallbackCwd, sink.targets, sink.startCwd);
        }
      }
    }
    return cwd;
  }
  const wrappedCwd = wrapperChangeDir(argv, cwd);
  collectUnwrapped(argv, wrappedCwd === undefined ? cwd : wrappedCwd, depth, sink, argv.some((a) => a.includes("(")));
  return cwd;
}

function collectUnwrapped(
  argv: readonly string[],
  cwd: TrackedCwd,
  depth: number,
  sink: WalkSink,
  scanStartingCwd: boolean,
): void {
  const inner = unwrapDirect(argv);
  let innerCwd = cwd;
  for (const stage of inner) {
    innerCwd = collectArgv(stage, innerCwd, depth + 1, sink);
  }
  if (scanStartingCwd) {
    for (const stage of inner) {
      collectArgv(stage, cwd, depth + 1, sink);
    }
  }
  if (inner.length === 0) {
    const viaRunner = unwrapPackageRunner(argv);
    if (viaRunner !== null) {
      const bin = viaRunner[0]!.replace(/(?!^)@[^/@]*$/, "");
      collectArgv([bin, ...viaRunner.slice(1)], cwd, depth + 1, sink);
      return;
    }
  }
  if (sink.targets) addTargets(programWriteTargets(exeBaseOf(argv[0]!), argv), cwd, sink.targets, sink.startCwd);
}

export function walkCommandArgvs(
  argv: readonly string[],
  cwd: Cwd,
  onArgv: ArgvVisitor,
  onDroppedHeredoc?: (text: string) => void,
): void {
  collectArgv(argv, cwd, 0, { onArgv, onDroppedHeredoc, maxDepth: MAX_UNWRAP_DEPTH, startCwd: cwd });
}

export function runCmdWriteTargetDetails(args: unknown, projectRoot: string): RunCmdWriteTarget[] {
  const rec = (args ?? {}) as Record<string, unknown>;
  if (typeof rec.command !== "string") return [];
  const parsed = parseCommand(separateUnquotedParens(rec.command));
  if (!parsed.ok) return [];
  const cwd = typeof rec.cwd === "string" && rec.cwd.length > 0 ? mapMsysWinPath(unscrubHomeDir(rec.cwd)) : undefined;
  const base = cwd === undefined ? resolve(projectRoot) : isAbsolute(cwd) ? resolve(cwd) : resolve(projectRoot, cwd);
  const out: RunCmdWriteTarget[] = [];
  collectStages(parsed.chain.stages, base, 0, { targets: out, maxDepth: WRITE_UNWRAP_DEPTH, startCwd: base });
  return out;
}
