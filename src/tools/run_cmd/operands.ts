import { isAbsolute, resolve } from "node:path";
import { isWin32MsysCriticalPath, mapMsysWinPath } from "../path-policy.ts";

const WIN_SLASH_SWITCH_EXES = new Set([
  "robocopy",
  "xcopy",
  "timeout",
  "findstr",
  "where",
  "taskkill",
  "icacls",
  "reg",
  "attrib",
  "fc",
  "comp",
]);

const GREP_EXES = new Set(["grep", "egrep", "fgrep"]);
const GREP_VALUED_FLAGS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-m",
  "--max-count",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
  "--include",
  "--exclude",
  "--exclude-dir",
  "--exclude-from",
  "--label",
  "-d",
  "--directories",
  "-D",
  "--devices",
  "--binary-files",
  "--color",
  "--colour",
]);
const RG_VALUED_FLAGS = new Set([
  "-e",
  "--regexp",
  "-f",
  "--file",
  "-g",
  "--glob",
  "--iglob",
  "-t",
  "--type",
  "-T",
  "--type-not",
  "--type-add",
  "-A",
  "--after-context",
  "-B",
  "--before-context",
  "-C",
  "--context",
  "-m",
  "--max-count",
  "-d",
  "--max-depth",
  "-j",
  "--threads",
  "--pre",
  "--pre-glob",
  "-E",
  "--encoding",
  "--color",
  "--engine",
  "--sort",
  "--sortr",
  "-M",
  "--max-columns",
  "--max-filesize",
  "--path-separator",
  "--replace",
  "--context-separator",
  "--field-context-separator",
  "--field-match-separator",
]);
const TREE_VALUED_FLAGS = new Set(["-L", "-P", "-I", "-o", "-H", "-T", "--charset", "--filelimit", "--sort", "--timefmt"]);
const LS_VALUED_FLAGS = new Set([
  "-w",
  "--width",
  "-T",
  "--tabsize",
  "-I",
  "--ignore",
  "--hide",
  "--format",
  "--sort",
  "--time",
  "--time-style",
  "--quoting-style",
  "--color",
  "--block-size",
  "--indicator-style",
]);
const DU_VALUED_FLAGS = new Set([
  "-d",
  "--max-depth",
  "-B",
  "--block-size",
  "-t",
  "--threshold",
  "-X",
  "--exclude-from",
  "--exclude",
  "--time",
  "--time-style",
  "--files0-from",
]);
const HEAD_TAIL_VALUED_FLAGS = new Set(["-n", "--lines", "-c", "--bytes", "-s", "--sleep-interval", "--pid"]);
const SORT_VALUED_FLAGS = new Set([
  "-k",
  "--key",
  "-t",
  "--field-separator",
  "-o",
  "--output",
  "-T",
  "--temporary-directory",
  "-S",
  "--buffer-size",
  "--parallel",
  "--compress-program",
  "--random-source",
  "--files0-from",
]);
const UNIQ_VALUED_FLAGS = new Set(["-f", "--skip-fields", "-s", "--skip-chars", "-w", "--check-chars"]);
const SED_AWK_VALUED_FLAGS = new Set(["-e", "--expression", "-f", "--file", "-F", "-v", "-i", "--in-place"]);
const FILE_READ_EXES = new Set(["cat", "tac", "less", "more", "wc", "file", "stat", "od", "xxd", "hexdump", "strings", "nl", "cut", "diff", "cmp", "md5sum", "sha1sum", "sha256sum", "base64", "type", "dir"]);
const GIT_VALUED_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
  "-m",
  "--message",
  "-n",
  "--max-count",
  "-L",
  "-S",
  "-G",
  "-O",
  "--format",
  "--pretty",
  "--since",
  "--until",
  "--author",
  "--grep",
  "--file",
  "-f",
]);

export function isWinSlashSwitch(exeBase: string, token: string): boolean {
  if (process.platform !== "win32") return false;
  if (isWin32MsysCriticalPath(token)) return false;
  if (exeBase === "tree") return /^\/[fa]$/i.test(token);
  if (WIN_SLASH_SWITCH_EXES.has(exeBase)) return /^\/[a-zA-Z0-9?:._-]+$/.test(token);
  return false;
}

export function resolveOperandAbs(raw: string, cwdAbs: string): { criticalMsys: true } | { criticalMsys: false; abs: string } {
  if (isWin32MsysCriticalPath(raw)) return { criticalMsys: true };
  const mapped = mapMsysWinPath(raw);
  const abs = isAbsolute(mapped) ? resolve(mapped) : resolve(cwdAbs, mapped);
  return { criticalMsys: false, abs };
}

const GIT_HISTORY_COMMANDS = new Set(["log", "shortlog", "rev-list", "show"]);
const GIT_TEXT_FLAGS = new Set(["--grep", "--author", "--committer", "--since", "--until", "--after", "--before"]);
const GIT_ATTACHED_TEXT_FLAGS = new Set([...GIT_TEXT_FLAGS, "--format", "--pretty"]);

export function stageOperandCandidates(exeBase: string, argv: readonly string[]): string[] {
  const out: string[] = [];
  const searchesHistory = exeBase === "git" && GIT_HISTORY_COMMANDS.has(argv[1] ?? "");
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
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (searchesHistory && eq < 0 && GIT_TEXT_FLAGS.has(a)) i += 1;
      if (eq > 0 && !(searchesHistory && GIT_ATTACHED_TEXT_FLAGS.has(a.slice(0, eq)))) out.push(a.slice(eq + 1));
      continue;
    }
    if (a.startsWith("-")) continue;
    if (isWinSlashSwitch(exeBase, a)) continue;
    out.push(a);
  }
  return out;
}

function findStartPaths(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "-H" || a === "-L" || a === "-P" || a.startsWith("-O")) continue;
    if (a === "-D") {
      i++;
      continue;
    }
    if (a === "!" || a === "(" || a === "," || a.startsWith("-")) break;
    out.push(a);
  }
  return out;
}

function scanPositionals(
  exeBase: string,
  argv: readonly string[],
  valuedFlags: ReadonlySet<string>,
  patternFlags?: ReadonlySet<string>,
): { positionals: string[]; fileArgs: string[]; sawPatternFlag: boolean; sawRecursiveFlag: boolean } {
  const positionals: string[] = [];
  const fileArgs: string[] = [];
  let sawPatternFlag = false;
  let sawRecursiveFlag = false;
  let endOfFlags = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (endOfFlags) {
      positionals.push(a);
      continue;
    }
    if (a === "--") {
      endOfFlags = true;
      continue;
    }
    if (isWinSlashSwitch(exeBase, a)) continue;
    if (a === "--recursive" || a === "--dereference-recursive" || (a.startsWith("-") && !a.startsWith("--") && /[rR]/.test(a))) {
      if (a === "--recursive" || a === "--dereference-recursive" || exeBase !== "ls" || a.includes("R")) {
        sawRecursiveFlag = true;
      }
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        const flag = a.slice(0, eq);
        const val = a.slice(eq + 1);
        if (patternFlags?.has(flag)) sawPatternFlag = true;
        if ((flag === "--file" || flag === "--exclude-from" || flag === "--files0-from") && val.length > 0) {
          fileArgs.push(val);
        }
        continue;
      }
      if (patternFlags?.has(a)) sawPatternFlag = true;
      if (valuedFlags.has(a)) {
        const next = argv[i + 1];
        if (a === "--file" && next !== undefined && next.length > 0) fileArgs.push(next);
        i++;
      }
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      if (valuedFlags.has(a)) {
        if (patternFlags?.has(a)) sawPatternFlag = true;
        const next = argv[i + 1];
        if (a === "-f" && next !== undefined && next.length > 0) fileArgs.push(next);
        i++;
        continue;
      }
      // Attached short flag value such as -efoo, -ffile, -n20.
      const two = a.slice(0, 2);
      if (valuedFlags.has(two) && a.length > 2) {
        if (patternFlags?.has(two)) sawPatternFlag = true;
        if (two === "-f") fileArgs.push(a.slice(2));
      }
      continue;
    }
    positionals.push(a);
  }
  return { positionals, fileArgs, sawPatternFlag, sawRecursiveFlag };
}

export function recursiveWalkTargets(exeBase: string, argv: readonly string[]): string[] | null {
  if (exeBase === "find") {
    const paths = findStartPaths(argv);
    return paths.length > 0 ? paths : ["."];
  }
  if (GREP_EXES.has(exeBase)) {
    const res = scanPositionals(exeBase, argv, GREP_VALUED_FLAGS, new Set(["-e", "--regexp", "-f", "--file"]));
    if (!res.sawRecursiveFlag) return null;
    const paths = res.sawPatternFlag ? res.positionals : res.positionals.slice(1);
    return paths.length > 0 ? paths : ["."];
  }
  if (exeBase === "rg") {
    const res = scanPositionals(exeBase, argv, RG_VALUED_FLAGS, new Set(["-e", "--regexp", "-f", "--file"]));
    const paths = res.sawPatternFlag ? res.positionals : res.positionals.slice(1);
    return paths.length > 0 ? paths : ["."];
  }
  if (exeBase === "tree") {
    const { positionals } = scanPositionals(exeBase, argv, TREE_VALUED_FLAGS);
    return positionals.length > 0 ? positionals : ["."];
  }
  if (exeBase === "ls") {
    const res = scanPositionals(exeBase, argv, LS_VALUED_FLAGS);
    if (!res.sawRecursiveFlag) return null;
    return res.positionals.length > 0 ? res.positionals : ["."];
  }
  if (exeBase === "du") {
    const { positionals } = scanPositionals(exeBase, argv, DU_VALUED_FLAGS);
    return positionals.length > 0 ? positionals : ["."];
  }
  return null;
}

export function stageReadPathOperands(exeBase: string, argv: readonly string[]): string[] {
  if (exeBase === "find") return findStartPaths(argv);
  if (GREP_EXES.has(exeBase)) {
    const res = scanPositionals(exeBase, argv, GREP_VALUED_FLAGS, new Set(["-e", "--regexp", "-f", "--file"]));
    return [...res.fileArgs, ...(res.sawPatternFlag ? res.positionals : res.positionals.slice(1))];
  }
  if (exeBase === "rg") {
    const res = scanPositionals(exeBase, argv, RG_VALUED_FLAGS, new Set(["-e", "--regexp", "-f", "--file"]));
    return [...res.fileArgs, ...(res.sawPatternFlag ? res.positionals : res.positionals.slice(1))];
  }
  if (exeBase === "tree") return scanPositionals(exeBase, argv, TREE_VALUED_FLAGS).positionals;
  if (exeBase === "ls") return scanPositionals(exeBase, argv, LS_VALUED_FLAGS).positionals;
  if (exeBase === "du") return scanPositionals(exeBase, argv, DU_VALUED_FLAGS).positionals;
  if (exeBase === "head" || exeBase === "tail") return scanPositionals(exeBase, argv, HEAD_TAIL_VALUED_FLAGS).positionals;
  if (exeBase === "sort") return scanPositionals(exeBase, argv, SORT_VALUED_FLAGS).positionals;
  if (exeBase === "uniq") return scanPositionals(exeBase, argv, UNIQ_VALUED_FLAGS).positionals;
  if (exeBase === "sed" || exeBase === "awk" || exeBase === "gawk") {
    const res = scanPositionals(exeBase, argv, SED_AWK_VALUED_FLAGS, new Set(["-e", "--expression", "-f", "--file"]));
    return [...res.fileArgs, ...(res.sawPatternFlag ? res.positionals : res.positionals.slice(1))];
  }
  if (exeBase === "git") return scanPositionals(exeBase, argv, GIT_VALUED_FLAGS).positionals;
  if (exeBase === "findstr") {
    const res = scanPositionals(exeBase, argv, new Set());
    return res.positionals.slice(1);
  }
  if (FILE_READ_EXES.has(exeBase)) return scanPositionals(exeBase, argv, new Set()).positionals;
  return [];
}
