import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { containedIn, isDotGitWritePath, isPolicyWritePath, isSecretPath, isSelfConfigPath, isSelfConfigWritePath } from "../../tools/contracts.ts";
import { safeCanonicalAbs } from "../../tools/path-policy.ts";
import { COMMAND_ROWS, LIFECYCLE_SCRIPTS, PYTHON_EXES, type CommandRow, type ValKind } from "./hook-answer-command-data.ts";

const realpath = realpathSync.native;
const EXE_SUFFIX_RE = /\.(exe|cmd|bat|com)$/i;
const URL_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|(?:^|[\s"'=,(])(?:data|file|javascript):)/i;
const NUMBER_RE = /^\d+$/;
const WORD_RE = /^[A-Za-z0-9_.:-]+$/;
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_./~^@{}-]*$/;
const SCRIPT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;
const RUNNER_LONG_FLAG_RE = /^--[a-z][a-z0-9-]*$/;
const BUN_SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const SHELL_VAR_RE = /\$[A-Za-z_{(]|%\w+%/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const PROTECTED_BASENAMES: ReadonlySet<string> = new Set([
  "package.json", "package-lock.json", "bun.lock", "bun.lockb", "bunfig.toml",
  "pnpm-lock.yaml", "yarn.lock", "pyproject.toml", "requirements.txt", "cargo.toml",
  "go.mod", "makefile", "gnumakefile", "agents.md", "claude.md",
  ".npmrc", ".yarnrc", ".yarnrc.yml", ".gitattributes", ".gitignore", ".gitmodules",
  ".envrc", ".pre-commit-config.yaml", ".pre-commit-config.yml",
  "lefthook.yml", "lefthook.yaml", ".lefthook.yml", ".lefthook.yaml",
  ".gitlab-ci.yml", ".gitlab-ci.yaml",
]);
const LATER_RUN_FOLDERS: ReadonlySet<string> = new Set([".husky", ".githooks", ".devcontainer", ".vscode", ".idea"]);

function matchesLocalProtected(abs: string, projectRoot?: string): boolean {
  const segments = (value: string): string[] =>
    value.replace(/\\/g, "/").split("/").map((seg, i) => {
      let s = seg.toLowerCase();
      if (!(i === 0 && /^[a-z]:$/.test(s))) { const colon = s.indexOf(":"); if (colon !== -1) s = s.slice(0, colon); }
      return s.replace(/[ .]+$/g, "");
    }).filter((s) => s.length > 0);
  let segs = segments(abs);
  if (projectRoot) {
    const rel = relative(resolve(projectRoot), abs);
    if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) segs = segments(rel);
  }
  if (segs.some((s, i) => LATER_RUN_FOLDERS.has(s) || (s === ".github" && segs[i + 1] === "workflows"))) return true;
  const skillFolder = segs.some((s, i) => s === "skills" && (i === 0 || segs[i - 1]!.startsWith(".")));
  return skillFolder || (segs.length > 0 && PROTECTED_BASENAMES.has(segs[segs.length - 1]!));
}

export function isProtectedPath(abs: string, projectRoot?: string, stateDir?: string, harnessRoot?: string): boolean {
  const resolved = projectRoot ? resolve(projectRoot, abs) : abs;
  const canon = safeCanonicalAbs(resolved);
  for (const target of canon === resolved ? [resolved] : [resolved, canon]) {
    if (projectRoot && isPolicyWritePath(target, projectRoot, undefined, stateDir)) return true;
    if (isSelfConfigPath(target, harnessRoot) || isSelfConfigWritePath(target, harnessRoot)) return true;
    if (isDotGitWritePath(target) || isSecretPath(target, stateDir) || matchesLocalProtected(target, projectRoot)) return true;
  }
  return false;
}

function hasBadAncestor(abs: string, projectRoot: string): boolean {
  if (!existsSync(projectRoot)) return false;
  let rootReal: string;
  try { rootReal = realpath(projectRoot); } catch { return true; }
  for (let cur = abs; ; cur = dirname(cur)) {
    try {
      if (lstatSync(cur).isSymbolicLink() && cur === abs) return true;
    } catch {
      if (dirname(cur) === cur) return true;
      continue;
    }
    // A link whose target is missing exists but has no real path; writing through it lands at the target.
    try { return !containedIn(rootReal, realpath(cur)); } catch { return true; }
  }
}

function isValidPath(val: string, projectRoot?: string, stateDir?: string, harnessRoot?: string): boolean {
  if (!val || val.startsWith("-") || val.startsWith("@") || /[=$%~]/.test(val)) return false;
  if (/[\0-\x1f\x7f]/.test(val) || /^[/\\]{2}/.test(val) || /^[/\\]\?\?[/\\]/.test(val)) return false;
  if (val.includes(":") && (process.platform !== "win32" || !/^[A-Za-z]:[\\/]/.test(val) || val.indexOf(":", 2) !== -1)) return false;
  if (val.split(/[\\/]/).includes("..")) return false;
  if (!projectRoot) return !isAbsolute(val) && !/^[A-Za-z]:/.test(val) && !isProtectedPath(val, undefined, stateDir, harnessRoot);
  const abs = resolve(projectRoot, val);
  if (!containedIn(resolve(projectRoot), abs) || hasBadAncestor(abs, projectRoot) || isProtectedPath(abs, projectRoot, stateDir, harnessRoot)) {
    return false;
  }
  try {
    const st = lstatSync(abs);
    if (st.isFile() && st.nlink > 1) return false;
  } catch {}
  return true;
}

function isExistingRegularFile(val: string, projectRoot?: string, stateDir?: string, harnessRoot?: string): boolean {
  if (!projectRoot || !isValidPath(val, projectRoot, stateDir, harnessRoot)) return false;
  const abs = resolve(projectRoot, val);
  try {
    const st = lstatSync(abs);
    return !st.isSymbolicLink() && st.isFile() && containedIn(realpath(projectRoot), realpath(abs));
  } catch { return false; }
}

function isValidValue(kind: ValKind, val: string, row: CommandRow, projectRoot?: string, stateDir?: string, harnessRoot?: string): boolean {
  if (kind === "text") return row.allowUrlInText === true || !URL_RE.test(val);
  if (URL_RE.test(val)) return false;
  if (kind === "number") return NUMBER_RE.test(val);
  if (kind === "word") return !val.startsWith("-") && WORD_RE.test(val) && val !== "..";
  if (kind === "ref") return REF_RE.test(val) && !val.startsWith("..");
  if (kind === "script") return SCRIPT_NAME_RE.test(val) && !LIFECYCLE_SCRIPTS.has(val.toLowerCase());
  if (kind === "goPkg") return val === "..." || val === "./..." || isValidPath(val.endsWith("/...") ? val.slice(0, -4) : val, projectRoot, stateDir, harnessRoot);
  return isValidPath(val, projectRoot, stateDir, harnessRoot);
}

function matchesExe(row: CommandRow, exe: string): boolean {
  return (typeof row.exe === "string" ? [row.exe] : row.exe).some((e) => e === exe || (e === "python" && PYTHON_EXES.test(exe)));
}

function matchRow(row: CommandRow, exe: string, args: readonly string[], projectRoot?: string, stateDir?: string, harnessRoot?: string): boolean {
  if (row.exact) return args.length === row.exact.length && row.exact.every((t, i) => args[i] === t);
  let i = 0;
  if (row.prefix) {
    if (args[i] === row.prefix[0]) i += row.prefix.length;
    else if (row.prefix[0] === "-m") return false;
  }
  if (row.sub) {
    if (Array.isArray(row.sub) && row.prefix?.[0] === "-m" && row.sub[0] === "ruff") {
      if (args[i] !== row.sub[0] || args[i + 1] !== row.sub[1]) return false;
      i += 2;
    } else {
      const subs = Array.isArray(row.sub) ? row.sub : [row.sub];
      if (!subs.includes(args[i++] ?? "")) return false;
    }
  }
  if (row.runner) {
    const file = args[i++];
    if (!file || !isExistingRegularFile(file, projectRoot, stateDir, harnessRoot)) return false;
    if (exe === "bun" && !BUN_SCRIPT_EXT_RE.test(file)) return false;
    return args.slice(i).every((t) => RUNNER_LONG_FLAG_RE.test(t) || (!isProtectedPath(t, projectRoot, stateDir, harnessRoot) && (isValidValue("word", t, row) || isValidPath(t, projectRoot, stateDir, harnessRoot))));
  }

  const boolSet = new Set(row.bool ?? []);
  const valMap = row.val ?? {};
  const eqSet = new Set(row.eq ?? []);
  const seen = new Set<string>();
  const pos: string[] = [];
  const ddPos: string[] = [];
  let afterDD = false;
  let hasE = false;

  while (i < args.length) {
    const tok = args[i++]!;
    if (!afterDD && row.dashDash && tok === "--") { afterDD = true; continue; }
    if (afterDD) { ddPos.push(tok); continue; }
    if (!afterDD && tok.startsWith("-") && tok.length > 1) {
      if (row.bareNum && /^-\d+$/.test(tok)) { seen.add("-n"); continue; }
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        const name = tok.slice(0, eq);
        const kind = valMap[name];
        if (!kind || !eqSet.has(name) || !isValidValue(kind, tok.slice(eq + 1), row, projectRoot, stateDir, harnessRoot)) return false;
        seen.add(name);
        continue;
      }
      if (boolSet.has(tok)) { seen.add(tok); continue; }
      if (tok in valMap) {
        const v = args[i++];
        if (v === undefined || !isValidValue(valMap[tok]!, v, row, projectRoot, stateDir, harnessRoot)) return false;
        seen.add(tok);
        if (tok === "-e") hasE = true;
        continue;
      }
      if (!tok.startsWith("--") && tok.length > 2) {
        const chars = tok.slice(1);
        for (let k = 0; k < chars.length; k++) {
          const fl = "-" + chars[k]!;
          if (boolSet.has(fl)) { seen.add(fl); continue; }
          if (fl in valMap) {
            const v = chars.slice(k + 1) || args[i++];
            if (v === undefined || !isValidValue(valMap[fl]!, v, row, projectRoot, stateDir, harnessRoot)) return false;
            seen.add(fl);
            if (fl === "-e") hasE = true;
            break;
          }
          return false;
        }
        continue;
      }
      return false;
    }
    pos.push(tok);
  }

  if (!ddPos.every((t) => isValidPath(t, projectRoot, stateDir, harnessRoot))) return false;
  if (row.require?.some((r) => !seen.has(r))) return false;
  if (row.sub === "switch" && (seen.has("-c") ? pos.length > 0 : pos.length !== 1)) return false;
  const totalPos = pos.length + ddPos.length;
  if ((row.minPos !== undefined && totalPos < row.minPos) || (row.maxPos !== undefined && totalPos > row.maxPos)) return false;
  if (row.pos === "none") return pos.length === 0;
  if (row.pos === "echoText") return pos.every((t) => !URL_RE.test(t) && !t.startsWith("-") && !t.startsWith("@") && !t.includes("=") && !SHELL_VAR_RE.test(t) && !t.split(/[\\/]/).includes("..") && !isProtectedPath(t, projectRoot, stateDir, harnessRoot));
  if (row.pos === "twoPathsFileSrc") return pos.length === 2 && isExistingRegularFile(pos[0]!, projectRoot, stateDir, harnessRoot) && [pos[1]!, join(pos[1]!, basename(pos[0]!))].every((t) => isValidPath(t, projectRoot, stateDir, harnessRoot));
  if (row.pos === "patternThenPath") return (hasE || (pos.length > 0 && isValidValue("text", pos[0]!, row))) && pos.slice(hasE ? 0 : 1).every((t) => isValidPath(t, projectRoot, stateDir, harnessRoot));
  if (row.pos === "refOrPath") return pos.every((t) => !isProtectedPath(t, projectRoot, stateDir, harnessRoot) && (isValidValue("path", t, row, projectRoot, stateDir, harnessRoot) || isValidValue("ref", t, row, projectRoot, stateDir, harnessRoot)));
  return pos.every((t) => isValidValue(row.pos as ValKind, t, row, projectRoot, stateDir, harnessRoot));
}

export function stageIsDisallowed(argv: readonly string[], projectRoot?: string, stateDir?: string, harnessRoot?: string): boolean {
  if (argv.length === 0) return true;
  const rawExe = argv[0]!;
  if (rawExe.length === 0 || ENV_ASSIGN_RE.test(rawExe) || rawExe.includes("/") || rawExe.includes("\\")) return true;
  const exe = rawExe.toLowerCase().replace(EXE_SUFFIX_RE, "");
  const rest = argv.slice(1);
  return !COMMAND_ROWS.some((row) => matchesExe(row, exe) && matchRow(row, exe, rest, projectRoot, stateDir, harnessRoot));
}
