import { isAbsolute, normalize, relative } from "node:path";

const EXE_SUFFIX_RE = /\.(exe|cmd|bat|com)$/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?:data|file|javascript):)/i;
const SCRIPT_NAME_RE = /^[A-Za-z0-9:._/@-]+$/;
const BUN_SCRIPT_EXT_RE = /\.(?:[cm]?[jt]sx?)$/i;
const PYTHON_EXE_RE = /^(?:python|py)(?:\d+(?:\.\d+)*)?$/;

const GIT_SAFE_BEFORE = new Set(["--no-pager", "-P", "--paginate", "-p", "--no-replace-objects"]);
const GIT_ALLOWED_SUBS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "add",
  "commit",
  "blame",
  "branch",
  "switch",
  "checkout",
  "restore",
  "tag",
  "merge",
  "rev-parse",
  "ls-files",
  "grep",
  "describe",
  "shortlog",
]);
const GIT_FORBIDDEN_FLAGS = new Set([
  "-c",
  "--config-env",
  "--exec",
  "--exec-path",
  "-x",
  "--extcmd",
  "-O",
  "--open-files-in-pager",
  "--ext-diff",
  "--output",
  "--upload-pack",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--attr-source",
  "--pager",
]);
const GIT_NO_FORCE_SUBS = new Set(["branch", "tag", "checkout"]);

const JS_PM_EXES = new Set(["npm", "pnpm", "yarn", "bun"]);
const JS_PM_SAFE_BEFORE = new Set(["--silent", "-s", "--verbose", "--quiet", "-q", "--no-color", "--color"]);

const PYTHON_ALLOWED_MODULES = new Set(["pytest", "unittest", "mypy", "ruff", "black", "compileall"]);

const CARGO_SAFE_BEFORE = new Set(["-q", "--quiet", "-v", "--verbose", "--offline", "--frozen", "--locked"]);
const CARGO_ALLOWED_SUBS = new Set(["build", "check", "test", "clippy", "fmt", "doc", "bench"]);
const GO_ALLOWED_SUBS = new Set(["build", "test", "vet", "fmt"]);
const DOTNET_ALLOWED_SUBS = new Set(["build", "test"]);

const PLAIN_ALLOWED_TOOLS = new Set([
  "tsc",
  "eslint",
  "prettier",
  "biome",
  "vitest",
  "jest",
  "mocha",
  "pytest",
  "ruff",
  "black",
  "mypy",
  "gofmt",
  "rustfmt",
  "make",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "grep",
  "rg",
  "echo",
  "pwd",
  "mkdir",
  "touch",
  "cp",
  "mv",
]);

function hasUrl(args: readonly string[]): boolean {
  return args.some((a) => URL_RE.test(a) || /https?:\/\/|\bdata:|file:\/\//i.test(a));
}

function isLocalScriptFile(arg: string | undefined, projectRoot?: string): boolean {
  if (!arg || arg.length === 0 || arg.startsWith("-") || URL_RE.test(arg)) return false;
  if (isAbsolute(arg)) {
    if (!projectRoot) return false;
    const rel = relative(normalize(projectRoot), normalize(arg));
    return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
  }
  const parts = arg.split(/[\\/]/);
  return !parts.some((p) => p === "..");
}

function skipHarmless(rest: readonly string[], allowed: ReadonlySet<string>): number {
  let i = 0;
  while (i < rest.length && allowed.has(rest[i]!)) i++;
  return i;
}

function checkGit(rest: readonly string[]): boolean {
  const idx = skipHarmless(rest, GIT_SAFE_BEFORE);
  const sub = rest[idx]?.toLowerCase();
  if (!sub || !GIT_ALLOWED_SUBS.has(sub)) return true;
  const tail = rest.slice(idx + 1);
  for (const tok of tail) {
    if (tok === "--") break;
    if (GIT_FORBIDDEN_FLAGS.has(tok)) return true;
    for (const flag of GIT_FORBIDDEN_FLAGS) {
      if (tok.startsWith(`${flag}=`)) return true;
    }
    if ((tok.startsWith("-c") || tok.startsWith("-x") || tok.startsWith("-O")) && tok.length > 2 && !tok.startsWith("--")) {
      return true;
    }
    if (GIT_NO_FORCE_SUBS.has(sub) && (tok === "-f" || tok === "--force" || tok === "-D")) {
      return true;
    }
  }
  return false;
}

function checkJsPm(exe: string, rest: readonly string[], projectRoot?: string): boolean {
  const idx = skipHarmless(rest, JS_PM_SAFE_BEFORE);
  const first = rest[idx];
  if (!first) return true;
  if (first === "test" || first === "t") return false;
  if (first === "run") {
    const scriptName = rest[idx + 1];
    return !scriptName || scriptName.startsWith("-") || !SCRIPT_NAME_RE.test(scriptName);
  }
  if (exe === "bun" && idx === 0 && BUN_SCRIPT_EXT_RE.test(first) && isLocalScriptFile(first, projectRoot)) return false;
  return true;
}

function checkPython(rest: readonly string[], projectRoot?: string): boolean {
  if (rest.length === 0) return true;
  if (rest[0] === "-m") {
    const mod = rest[1]?.toLowerCase();
    return !mod || !PYTHON_ALLOWED_MODULES.has(mod);
  }
  return !isLocalScriptFile(rest[0], projectRoot);
}

/**
 * Strict allow-list: returns true (disallowed) unless the command stage is a known-ordinary
 * program, subcommand, and harmless flag set inside the project.
 */
export function stageIsDisallowed(argv: readonly string[], projectRoot?: string): boolean {
  if (argv.length === 0) return true;
  const rawExe = argv[0]!;
  if (rawExe.length === 0 || ENV_ASSIGN_RE.test(rawExe)) return true;
  if (rawExe.includes("/") || rawExe.includes("\\")) return true;
  const exe = rawExe.toLowerCase().replace(EXE_SUFFIX_RE, "");
  const rest = argv.slice(1);
  if (hasUrl(rest)) return true;

  if (exe === "git") return checkGit(rest);
  if (JS_PM_EXES.has(exe)) return checkJsPm(exe, rest, projectRoot);
  if (exe === "node") return !isLocalScriptFile(rest[0], projectRoot);
  if (PYTHON_EXE_RE.test(exe)) return checkPython(rest, projectRoot);
  if (exe === "deno") return rest[0] !== "run" || !isLocalScriptFile(rest[1], projectRoot);
  if (exe === "cargo") {
    const idx = skipHarmless(rest, CARGO_SAFE_BEFORE);
    const sub = rest[idx]?.toLowerCase();
    return !sub || !CARGO_ALLOWED_SUBS.has(sub);
  }
  if (exe === "go") {
    const sub = rest[0]?.toLowerCase();
    return !sub || !GO_ALLOWED_SUBS.has(sub);
  }
  if (exe === "dotnet") {
    const sub = rest[0]?.toLowerCase();
    if (!sub || !DOTNET_ALLOWED_SUBS.has(sub)) return true;
    return !rest.slice(1).includes("--no-restore");
  }
  if (PLAIN_ALLOWED_TOOLS.has(exe)) return false;
  return true;
}
