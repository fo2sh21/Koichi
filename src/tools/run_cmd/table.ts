import { changesSystem } from "./system-commands.ts";
import type { EffectClass } from "../contracts.ts";
import { isGhRead } from "../gh-read.ts";
import { classifyVercelStage } from "./vercel.ts";
import { stageReadPathOperands } from "./operands.ts";
import { inlineCodeOf } from "./inline-code.ts";
import { bunSubcommandIndex } from "./unwrap-tables.ts";

export interface StageClass {
  effectClass: EffectClass;
  readOnly: boolean;
  runsProjectCode: boolean;
}

const READONLY_GIT = new Set(["status", "log", "diff", "show", "blame", "ls-files", "rev-parse", "grep"]);
const READONLY_TOOLS = new Set([
  "rg",
  "grep",
  "findstr",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "which",
  "where",
  "tree",
]);
const OPAQUE_EXES = new Set([
  "npx",
  "bunx",
  "pnpx",
  "uvx",
  "pipx",
  "powershell",
  "pwsh",
  "cmd",
  "bash",
  "sh",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "nu",
  "wsl",
  "eval",
  "sudo",
  "runas",
  "timeout",
  "nohup",
  "setsid",
  "nice",
  "stdbuf",
  "taskset",
  "flock",
  "unshare",
  "chroot",
  "su",
  "doas",
  "pkexec",
  "strace",
  "valgrind",
  "watch",
  "runuser",
  "nsenter",
  "cscript",
  "wscript",
  "mshta",
  "rundll32",
]);
const GRANT_ARITY_2 = new Set(["git", "npm", "bun", "pnpm", "yarn", "cargo", "go", "docker", "gh"]);
const FIND_WRITE_FLAGS = new Set(["-exec", "-execdir", "-delete", "-ok"]);
const VERSION_FLAGS = new Set(["--version", "-v", "--help"]);
const WRITING_ARGS = new Set(["-o", "-O", "--output", "--out", "--out-file", "--outDir", "--outdir", "--target-dir", "--prefix", "--directory", "--output-dir"]);
const ONLY_MATCHING_O = new Set(["rg", "grep", "git", "findstr"]);
const FIND_FILE_ACTIONS = new Set(["-fprint", "-fprint0", "-fprintf", "-fls"]);
const INSTALL_SUBS = new Set(["install", "i", "add", "ci"]);
const BUN_NON_CODE = new Set(["install", "i", "add", "remove", "rm", "update", "outdated", "pm", "link", "unlink", "init", "create", "upgrade", "x", "test", "run", "publish", "build"]);
export const SCRIPT_EXT = /\.(js|mjs|cjs|ts|mts|cts|tsx|jsx|py)$/i;

const READONLY: StageClass = { effectClass: "process_spawn", readOnly: true, runsProjectCode: false };
const OPAQUE: StageClass = { effectClass: "opaque", readOnly: false, runsProjectCode: false };
const SELF_CONFIG: StageClass = { effectClass: "self_config", readOnly: false, runsProjectCode: false };
const EXTERNAL: StageClass = { effectClass: "external_service", readOnly: false, runsProjectCode: false };
const NETWORK: StageClass = { effectClass: "network_call", readOnly: false, runsProjectCode: false };
const RUNS_CODE: StageClass = { effectClass: "process_spawn", readOnly: false, runsProjectCode: true };
const SYSTEM: StageClass = { effectClass: "persistent_effect", readOnly: false, runsProjectCode: false };
const DEFAULT: StageClass = { effectClass: "process_spawn", readOnly: false, runsProjectCode: false };

export function exeBaseOf(argv0: string): string {
  const base = argv0.split(/[/\\]/).pop() ?? argv0;
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
}

export function grantArity(exeBase: string): number {
  return GRANT_ARITY_2.has(exeBase) ? 2 : 1;
}

export const GIT_VALUED_GLOBALS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
  "--attr-source",
]);

export function gitSubcommand(rest: string[]): string[] {
  const out = [...rest];
  while (out.length > 0) {
    const a = out[0]!;
    if (a === "--") {
      out.splice(0, 1);
      break;
    }
    if (GIT_VALUED_GLOBALS.has(a)) {
      out.splice(0, 2);
    } else if (a.startsWith("-")) {
      out.splice(0, 1);
    } else {
      break;
    }
  }
  return out;
}

function gitHasUnsafeLeadingGlobal(rest: string[]): boolean {
  for (const a of rest) {
    if (!a.startsWith("-")) return false;
    if (a === "--no-pager" || a === "-P") continue;
    return true;
  }
  return true;
}

function gitHasConfigOverride(rest: string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--") return false;
    if (a === "-c" || (a.startsWith("-c") && a.length > 2) || a.startsWith("--config-env")) return true;
    if (GIT_VALUED_GLOBALS.has(a)) i++;
    else if (!a.startsWith("-")) return false;
  }
  return false;
}

export function writesOutput(exe: string, a: string): boolean {
  if (a === "-o" || a === "-O") return !ONLY_MATCHING_O.has(exe);
  if (a === "-d") return exe === "unzip";
  if ((a.startsWith("-o") || a.startsWith("-O")) && a.length > 2 && !a.startsWith("--")) {
    return !ONLY_MATCHING_O.has(exe);
  }
  return WRITING_ARGS.has(a) || [...WRITING_ARGS].some((f) => f.startsWith("--") && a.startsWith(`${f}=`));
}

// GNU sort accepts any unambiguous prefix of --output and -o inside a flag cluster; uniq writes its second operand.
function filterWritesOrRuns(exe: string, rest: string[]): boolean {
  if (exe === "sort") return rest.some((a) => /^-[bcCdfghimMnrRsuVz]*o/.test(a) || a.startsWith("--o") || a.startsWith("--co"));
  if (exe === "uniq") return stageReadPathOperands(exe, [exe, ...rest]).length > 1;
  return exe === "rg" && rest.some((a) => a.startsWith("--hostname-bin"));
}

function isPython(exe: string): boolean {
  return exe === "python" || exe === "py" || /^python3(\.\d+)?$/.test(exe);
}

function hasScriptFile(args: string[]): boolean {
  return args.some((a) => !a.startsWith("-") && SCRIPT_EXT.test(a));
}

function isHostArg(a: string): boolean {
  return a.includes(":") && !/^[A-Za-z]:([\\/]|$)/.test(a);
}

function isEnvAssignment(a: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(a);
}

function envRunsCommand(rest: string[]): boolean {
  let i = 0;
  while (i < rest.length) {
    const a = rest[i]!;
    if (a === "--") {
      i++;
      while (i < rest.length && isEnvAssignment(rest[i]!)) i++;
      return i < rest.length;
    }
    if (a === "-u" || a === "--unset") {
      i += 2;
      continue;
    }
    if (a.startsWith("-") && !a.includes("=")) {
      i++;
      continue;
    }
    if (isEnvAssignment(a)) {
      i++;
      continue;
    }
    return true;
  }
  return false;
}

function gitRunsUploadPack(rest: string[]): boolean {
  const afterSub = gitSubcommand(rest).slice(1);
  return afterSub.some(
    (a) =>
      a === "-u" ||
      a === "--upload-pack" ||
      a === "--receive-pack" ||
      a.startsWith("--upload-pack=") ||
      a.startsWith("--receive-pack=") ||
      (a.startsWith("-u") && a.length > 2),
  );
}

const GIT_CONFIG_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--list",
  "-l",
]);

export function isGitConfigRead(rest: string[]): boolean {
  if (rest.some((a) => GIT_CONFIG_READ_FLAGS.has(a))) return true;
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--file" || a === "--blob") {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    return a === "get" || a === "list";
  }
  return false;
}

const TSC_WRITE_FLAGS = new Set([
  "--outfile",
  "--outdir",
  "--declarationdir",
  "--tsbuildinfofile",
  "--generatetrace",
  "--generatecpuprofile",
  "--incremental",
  "--out",
]);

const BUN_INERT_FLAGS = new Set(["--bun", "--smol", "--silent"]);

function isTscReadOnly(args: readonly string[]): boolean {
  const noEmit = args.findIndex((a) => /^--?noemit$/i.test(a));
  if (noEmit < 0 || args[noEmit + 1]?.toLowerCase() === "false") return false;
  return !args.some((a) => {
    if (writesOutput("tsc", a)) return true;
    const lower = a.toLowerCase().replace(/^-(?=[a-z]{2})/, "--");
    const flag = lower.startsWith("--") && lower.includes("=") ? lower.slice(0, lower.indexOf("=")) : lower;
    return TSC_WRITE_FLAGS.has(flag);
  });
}

function isWindowsTimeoutSleep(rest: string[]): boolean {
  return rest.length > 0 && rest.every((a) => /^\/(t|nobreak)$/i.test(a) || /^-?\d+$/.test(a));
}

export function classifyStage(argv: string[]): StageClass {
  if (argv.length === 0) return OPAQUE;
  const exe = exeBaseOf(argv[0]!);
  const rest = argv.slice(1);
  if (changesSystem(exe, rest)) return SYSTEM;
  if (exe === "agent-browser" || exe === "agent-desktop") {
    return classifyVercelStage(exe, rest);
  }
  if (exe === "bun") {
    const bunSub = bunSubcommandIndex(rest);
    if (rest[bunSub] === "x") {
      const afterX = rest.slice(bunSub + 1);
      const target = afterX[0];
      const inert = rest.slice(0, bunSub).every((a) => BUN_INERT_FLAGS.has(a));
      if (inert && target !== undefined && exeBaseOf(target) === "tsc" && isTscReadOnly(afterX.slice(1))) {
        return READONLY;
      }
      return OPAQUE;
    }
  }
  if (exe === "npm" && rest[0] === "exec") return OPAQUE;
  if (exe === "pnpm" && (rest[0] === "exec" || rest[0] === "dlx")) return OPAQUE;
  if (exe === "yarn" && rest[0] === "dlx") return OPAQUE;
  if (exe === "timeout" && isWindowsTimeoutSleep(rest)) return DEFAULT;
  if (OPAQUE_EXES.has(exe)) return OPAQUE;
  if (exe === "rg" && rest.some((a) => a === "--pre" || a.startsWith("--pre="))) return OPAQUE;
  if (exe === "find" && rest.some((a) => a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir")) {
    return OPAQUE;
  }
  if (exe === "xargs") return OPAQUE;
  if (exe === "env" && envRunsCommand(rest)) return OPAQUE;
  if (exe === "perl" && rest.some((a) => a.startsWith("-e") || a.startsWith("-E"))) return OPAQUE;
  if (exe === "ruby" && rest.some((a) => a.startsWith("-e"))) return OPAQUE;
  if (exe === "php" && rest.some((a) => a.startsWith("-r"))) return OPAQUE;
  if ((exe === "pypy" || exe === "pypy3") && rest.some((a) => a.startsWith("-c"))) return OPAQUE;
  if (exe === "git" && gitRunsUploadPack(rest)) return OPAQUE;
  if ((exe === "node" || exe === "bun" || exe === "deno") && inlineCodeOf(exe, rest) !== null) {
    return RUNS_CODE;
  }
  if (isPython(exe) && inlineCodeOf(exe, rest) !== null) return RUNS_CODE;
  if (rest.length === 1 && VERSION_FLAGS.has(rest[0]!)) return READONLY;
  if (exe === "git" && rest.length > 0 && rest[0]!.startsWith("-") && gitHasUnsafeLeadingGlobal(rest)) return OPAQUE;
  if (exe === "git" && gitHasConfigOverride(rest)) return OPAQUE;
  if (exe === "git" && gitSubcommand(rest)[0] === "push") return EXTERNAL;
  if (exe === "gh") return isGhRead(rest) ? NETWORK : EXTERNAL;
  if ((exe === "npm" || exe === "bun" || exe === "pnpm" || exe === "yarn") && rest[0] === "publish") return EXTERNAL;
  if (exe === "vercel" || exe === "netlify") return EXTERNAL;
  if ((exe === "wrangler" || exe === "firebase") && rest[0] === "deploy") return EXTERNAL;
  if (exe === "ssh" || exe === "scp" || exe === "sftp") return EXTERNAL;
  if (exe === "rsync" && rest.some(isHostArg)) return EXTERNAL;
  if (exe === "curl" || exe === "wget" || exe === "invoke-webrequest") return NETWORK;
  if (exe === "bun" && (rest[0] === "test" || rest[0] === "run")) return RUNS_CODE;
  if (exe === "bun" && rest[0] !== undefined && (SCRIPT_EXT.test(rest[0]) || rest[0].includes("/") || rest[0].includes("\\"))) {
    return RUNS_CODE;
  }
  if ((exe === "npm" || exe === "pnpm" || exe === "yarn" || exe === "bun") && INSTALL_SUBS.has(rest[0] ?? "")) return RUNS_CODE;
  if (exe === "bun" && rest[0] !== undefined && !rest[0].startsWith("-") && !BUN_NON_CODE.has(rest[0])) return RUNS_CODE;
  if (exe === "npm" && (rest[0] === "test" || rest[0] === "run" || rest[0] === "start")) return RUNS_CODE;
  if ((exe === "pnpm" || exe === "yarn") && (rest[0] === "test" || rest[0] === "run")) return RUNS_CODE;
  if (exe === "node" && hasScriptFile(rest)) return RUNS_CODE;
  if (isPython(exe) && hasScriptFile(rest)) return RUNS_CODE;
  if (exe === "pytest" || exe === "vitest" || exe === "jest") return RUNS_CODE;
  if (exe === "make") return RUNS_CODE;
  if (isPython(exe) && rest.includes("-m")) return RUNS_CODE;
  if (exe === "pip" && rest[0] === "install") return RUNS_CODE;
  if (exe === "uv" && rest[0] === "run") return RUNS_CODE;
  if (exe === "uv" && rest[0] === "pip" && rest[1] === "install") return RUNS_CODE;
  if (exe === "node" && rest.some((a) => a === "--test" || a === "--run" || a.startsWith("--test=") || a.startsWith("--run=") || a.startsWith("--test-")))
    return RUNS_CODE;
  if (exe === "dotnet" && (rest[0] === "run" || rest[0] === "test" || rest[0] === "build")) return RUNS_CODE;
  if (exe === "gradle" || exe === "gradlew" || exe === "mvn" || exe === "mvnw") return RUNS_CODE;
  if (exe === "deno" && (rest[0] === "run" || rest[0] === "test")) return RUNS_CODE;
  if ((exe === "cargo" || exe === "go") && (rest[0] === "test" || rest[0] === "run" || rest[0] === "build")) {
    return RUNS_CODE;
  }
  if (exe === "git") {
    const sub = gitSubcommand(rest);
    if (sub[0] === "config") {
      return isGitConfigRead(sub) ? READONLY : SELF_CONFIG;
    }
    if (
      sub[0] === "commit" ||
      sub[0] === "merge" ||
      sub[0] === "rebase" ||
      sub[0] === "pull" ||
      sub[0] === "checkout" ||
      sub[0] === "am" ||
      sub[0] === "cherry-pick"
    ) {
      return RUNS_CODE;
    }
  }
  if (rest.some((a) => writesOutput(exe, a))) return DEFAULT;
  if (exe === "git" && gitSubcommand(rest)[0] === "grep" && rest.some((a) => a === "-O" || a.startsWith("-O") || a.startsWith("--open-files-in-pager"))) {
    return DEFAULT;
  }
  if (exe === "find" && rest.some((a) => FIND_FILE_ACTIONS.has(a))) return DEFAULT;
  if (exe === "git" && READONLY_GIT.has(gitSubcommand(rest)[0] ?? "")) return READONLY;
  if (
    exe === "git" &&
    gitSubcommand(rest)[0] === "branch" &&
    gitSubcommand(rest)
      .slice(1)
      .every((a) => a === "--list" || a === "-a" || a === "-v")
  ) {
    return READONLY;
  }
  if (filterWritesOrRuns(exe, rest)) return DEFAULT;
  if (READONLY_TOOLS.has(exe)) return READONLY;
  if (exe === "find") return rest.some((a) => FIND_WRITE_FLAGS.has(a)) ? DEFAULT : READONLY;
  if (exe === "tsc" && isTscReadOnly(rest)) return READONLY;
  return DEFAULT;
}
