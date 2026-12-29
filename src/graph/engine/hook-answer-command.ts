import {
  BUN_VALUE_FLAGS,
  ENV_LONG_VALUE_FLAGS,
  ENV_SHORT_VALUE_FLAGS,
  MAX_UNWRAP_DEPTH,
  NPM_VALUE_FLAGS,
  PNPM_VALUE_FLAGS,
  START_SKIP_FLAGS,
  START_VALUE_FLAGS,
  WRAPPER_SPECS,
  YARN_VALUE_FLAGS,
  skipFlagged,
} from "../../tools/run_cmd/unwrap-tables.ts";
import { GIT_VALUED_GLOBALS } from "../../tools/run_cmd/table.ts";

const EXE_SUFFIX_RE = /\.(exe|cmd|bat|com|ps1|sh)$/i;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const PIP_EXE_RE = /^pip\d*(?:\.\d+)*$/;
const PYTHON_EXE_RE = /^(?:python|py)\d*(?:\.\d+)*$/;
const NPM_EXE_RE = /^npm\d*(?:\.\d+)*$/;
const PNPM_EXE_RE = /^pnpm\d*(?:\.\d+)*$/;
const YARN_EXE_RE = /^yarn\d*(?:\.\d+)*$/;
const BUN_EXE_RE = /^bun\d*(?:\.\d+)*$/;
const NODE_EXE_RE = /^node\d*(?:\.\d+)*$/;
const DENO_EXE_RE = /^deno\d*(?:\.\d+)*$/;
const CARGO_EXE_RE = /^cargo\d*(?:\.\d+)*$/;
const GO_EXE_RE = /^go\d*(?:\.\d+)*$/;

const ALWAYS_DISALLOWED_EXES = new Set([
  "npx",
  "bunx",
  "pnpx",
  "uvx",
  "pipx",
  "corepack",
  "winget",
  "choco",
  "scoop",
  "brew",
  "apt",
  "apt-get",
  "aptitude",
  "dnf",
  "yum",
  "zypper",
  "pacman",
  "apk",
  "snap",
  "flatpak",
  "nix",
  "nix-shell",
  "nix-env",
  "nix-build",
  "mise",
  "asdf",
  "volta",
  "fnm",
  "nvm",
  "rustup",
  "pipenv",
  "conda",
  "mamba",
  "micromamba",
  "easy_install",
  "cmd",
  "powershell",
  "pwsh",
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "nu",
  "csh",
  "tcsh",
  "ash",
  "wsl",
  "eval",
  "source",
  "exec",
  "cscript",
  "wscript",
  "mshta",
  "rundll32",
  "ssh",
  "sudo",
  "doas",
  "pkexec",
  "su",
  "runuser",
  "runas",
  "sg",
  "chroot",
  "unshare",
  "nsenter",
  "watch",
  "perl",
  "ruby",
  "php",
  "lua",
  "awk",
  "gawk",
  "mawk",
]);

const GIT_SAFE_BOOL_FLAGS = new Set(["--no-pager", "-P", "--paginate", "-p", "--no-replace-objects", "--bare", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs"]);
const GIT_DISALLOWED_SUBCOMMANDS = new Set([
  "push",
  "remote",
  "config",
  "fetch",
  "pull",
  "clone",
  "submodule",
  "subtree",
  "send-email",
  "bundle",
  "archive",
  "ls-remote",
  "request-pull",
  "daemon",
  "credential",
  "alias",
  "filter-branch",
  "gc",
  "hook",
  "instaweb",
  "svn",
  "p4",
  "cvsimport",
]);

const NPM_EXTRA_VALUE_FLAGS = new Set([
  ...NPM_VALUE_FLAGS,
  "--location",
  "--save-prefix",
  "--omit",
  "--include",
  "--audit-level",
  "--workspaces-update",
]);
const NPM_SAFE_BOOL_FLAGS = new Set([
  "--silent",
  "-s",
  "--verbose",
  "--quiet",
  "-q",
  "--json",
  "--long",
  "-l",
  "--all",
  "-a",
  "--no-color",
  "--color",
  "--no-fund",
  "--no-audit",
  "--no-progress",
  "--workspaces",
  "--ws",
  "--if-present",
  "--offline",
]);
const NPM_DISALLOWED_SUBCOMMANDS = new Set([
  "install",
  "i",
  "in",
  "ins",
  "inst",
  "insta",
  "instal",
  "isnt",
  "isnta",
  "isntal",
  "isntall",
  "add",
  "ci",
  "clean-install",
  "uninstall",
  "un",
  "unlink",
  "remove",
  "rm",
  "r",
  "update",
  "up",
  "upgrade",
  "udpate",
  "publish",
  "unpublish",
  "exec",
  "x",
  "create",
  "init",
  "install-test",
  "it",
  "install-ci-test",
  "cit",
  "dedupe",
  "ddp",
  "link",
  "ln",
  "rebuild",
  "rb",
  "config",
  "set",
  "login",
  "adduser",
  "logout",
  "token",
  "owner",
  "dist-tag",
]);

const PNPM_EXTRA_VALUE_FLAGS = new Set([...PNPM_VALUE_FLAGS, "-w", "--workspace", "--prefix", "--color"]);
const PNPM_SAFE_BOOL_FLAGS = new Set(["--silent", "-s", "--verbose", "--quiet", "-q", "--recursive", "-r", "--if-present", "--offline", "--no-color", "--frozen-lockfile"]);
const PNPM_DISALLOWED_SUBCOMMANDS = new Set([
  "install",
  "i",
  "add",
  "ci",
  "remove",
  "rm",
  "un",
  "uninstall",
  "update",
  "up",
  "upgrade",
  "publish",
  "dlx",
  "exec",
  "create",
  "init",
  "link",
  "ln",
  "unlink",
  "rebuild",
  "rb",
  "fetch",
  "import",
  "patch",
  "patch-commit",
  "store",
  "setup",
  "self-update",
  "config",
  "set",
  "login",
  "adduser",
]);

const YARN_EXTRA_VALUE_FLAGS = new Set([...YARN_VALUE_FLAGS, "--prefix", "--mode", "--emoji"]);
const YARN_SAFE_BOOL_FLAGS = new Set(["--silent", "-s", "--verbose", "--quiet", "-q", "--json", "--offline", "--immutable", "--frozen-lockfile", "--no-color"]);
const YARN_DISALLOWED_SUBCOMMANDS = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "upgrade",
  "up",
  "publish",
  "dlx",
  "create",
  "init",
  "link",
  "unlink",
  "rebuild",
  "set",
  "plugin",
  "config",
  "login",
  "npm",
  "exec",
]);

const BUN_SAFE_BOOL_FLAGS = new Set(["--silent", "--verbose", "--quiet", "--watch", "--hot", "--no-clear-screen", "--smol"]);
const BUN_DISALLOWED_SUBCOMMANDS = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "uninstall",
  "update",
  "up",
  "upgrade",
  "publish",
  "x",
  "create",
  "init",
  "link",
  "unlink",
  "patch",
  "pm",
  "eval",
]);

const PIP_VALUE_FLAGS = new Set([
  "-i",
  "--index-url",
  "--extra-index-url",
  "-f",
  "--find-links",
  "-t",
  "--target",
  "--prefix",
  "--root",
  "--cache-dir",
  "--python",
  "--trusted-host",
  "-c",
  "--constraint",
  "-r",
  "--requirement",
  "--proxy",
  "--retries",
  "--timeout",
  "--cert",
  "--client-cert",
  "-C",
  "--config-settings",
  "--report",
  "--log",
]);
const PIP_SAFE_BOOL_FLAGS = new Set(["-q", "--quiet", "-v", "--verbose", "--no-input", "--no-color", "--disable-pip-version-check"]);
const PIP_DISALLOWED_SUBCOMMANDS = new Set(["install", "uninstall", "download", "wheel", "config", "index", "cache"]);

const UV_VALUE_FLAGS = new Set([
  "--project",
  "-C",
  "--directory",
  "-p",
  "--python",
  "--cache-dir",
  "--config-file",
  "--index",
  "--default-index",
  "--index-url",
  "--extra-index-url",
  "-f",
  "--find-links",
  "--link-mode",
  "--color",
]);
const UV_SAFE_BOOL_FLAGS = new Set(["-q", "--quiet", "-v", "--verbose", "--offline", "--no-cache", "--no-progress", "--frozen", "--locked"]);
const UV_DISALLOWED_SUBCOMMANDS = new Set(["add", "remove", "sync", "lock", "init", "tool", "uvx", "x", "python", "self", "publish", "export"]);
const UV_PIP_SAFE_SUBCOMMANDS = new Set(["list", "show", "freeze", "check"]);

const PYTHON_DISALLOWED_MODULES = new Set([
  "pip",
  "pip3",
  "pipx",
  "uv",
  "poetry",
  "pdm",
  "ensurepip",
  "easy_install",
  "setuptools",
  "venv",
  "runpy",
  "code",
  "http",
  "http.server",
  "webbrowser",
  "urllib",
  "requests",
  "subprocess",
]);

const OTHER_PKG_DISALLOWED: Readonly<Record<string, ReadonlySet<string>>> = {
  poetry: new Set(["install", "add", "remove", "update", "lock", "init", "new", "publish", "self", "config", "source", "plugin", "env"]),
  pdm: new Set(["install", "add", "remove", "update", "lock", "init", "publish", "self", "config", "use", "import"]),
  gem: new Set(["install", "uninstall", "update", "fetch", "push", "build", "pristine", "cert", "sources"]),
  composer: new Set(["install", "require", "remove", "update", "create-project", "init", "global", "self-update", "config", "exec", "publish"]),
  deno: new Set(["install", "uninstall", "add", "remove", "upgrade", "publish", "eval", "init", "x", "dx"]),
  dotnet: new Set(["add", "remove", "restore", "tool", "workload", "new", "nuget", "paket", "install"]),
};

const OTHER_PKG_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  poetry: new Set(["-C", "--directory", "-P", "--project"]),
  pdm: new Set(["-p", "--project", "-G", "--group"]),
  gem: new Set([]),
  composer: new Set(["-d", "--working-dir"]),
  deno: new Set(["-c", "--config", "--env-file", "--import-map", "--lock", "--log-level"]),
  dotnet: new Set(["-c", "--configuration", "-f", "--framework", "-r", "--runtime", "--verbosity", "-v"]),
};

const CARGO_VALUE_FLAGS = new Set(["--manifest-path", "-p", "--package", "--target", "--target-dir", "-Z", "--config", "-F", "--features", "--color"]);
const CARGO_SAFE_BOOL_FLAGS = new Set(["-q", "--quiet", "-v", "--verbose", "--offline", "--frozen", "--locked", "--workspace", "--all-targets", "--all-features", "--release", "--no-default-features"]);
const CARGO_DISALLOWED_SUBCOMMANDS = new Set(["install", "uninstall", "add", "remove", "rm", "update", "publish", "fetch", "vendor", "init", "new", "login", "owner", "yank", "binstall"]);

const GO_VALUE_FLAGS = new Set(["-C"]);
const GO_SAFE_BOOL_FLAGS = new Set([]);
const GO_DISALLOWED_SUBCOMMANDS = new Set(["get", "install", "mod", "generate", "telemetry", "env"]);

const PASS_THROUGH_WRAPPERS = new Set(["xargs", "nice", "timeout", "time", "stdbuf", "setsid", "nohup", "flock", "taskset", "strace", "ltrace"]);

function normalizeExeName(argv0: string): string {
  const base = (argv0.split(/[/\\]/).pop() ?? argv0).toLowerCase();
  return base.replace(EXE_SUFFIX_RE, "");
}

function findSubcommand(
  rest: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { sub: string; index: number } | null {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") {
      const next = rest[i + 1];
      return next ? { sub: next.toLowerCase(), index: i + 1 } : null;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq > 0) {
        const key = tok.slice(0, eq);
        if (valueFlags.has(key)) continue;
        return null;
      }
      if (valueFlags.has(tok)) {
        if (i + 1 >= rest.length) return null;
        i++;
        continue;
      }
      if (boolFlags.has(tok)) continue;
      return null;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      if (valueFlags.has(tok)) {
        if (i + 1 >= rest.length) return null;
        i++;
        continue;
      }
      if (boolFlags.has(tok)) continue;
      const two = tok.slice(0, 2);
      if (valueFlags.has(two) && tok.length > 2) continue;
      return null;
    }
    return { sub: tok.toLowerCase(), index: i };
  }
  return null;
}

function skipEnvPrefix(argv: readonly string[]): string[] | null {
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") {
      i++;
      break;
    }
    if (a === "-S" || a === "--split-string" || a.startsWith("--split-string=")) return null;
    if (a.startsWith("--")) {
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
        if (a[j] === "S") return null;
        if (ENV_SHORT_VALUE_FLAGS.has(a[j]!)) {
          i += j === a.length - 1 ? 2 : 1;
          consumed = true;
          break;
        }
      }
      if (!consumed) i++;
      continue;
    }
    if (ENV_ASSIGN_RE.test(a)) {
      i++;
      continue;
    }
    break;
  }
  return argv.slice(i);
}

function skipStartPrefix(argv: readonly string[]): string[] | null {
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    const low = a.toLowerCase();
    if (START_SKIP_FLAGS.has(low)) {
      i++;
      continue;
    }
    if (START_VALUE_FLAGS.has(low)) {
      if (i + 1 >= argv.length) return null;
      i += 2;
      continue;
    }
    if (low.startsWith("/")) return null;
    if (a === "") {
      i++;
      continue;
    }
    break;
  }
  const rest = argv.slice(i);
  if (rest.length === 0) return null;
  return rest;
}

function checkGit(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") {
      const next = rest[i + 1];
      return next ? GIT_DISALLOWED_SUBCOMMANDS.has(next.toLowerCase()) : false;
    }
    if (tok === "-c" || tok === "--config-env" || tok.startsWith("-c=") || tok.startsWith("--config-env=")) {
      return true;
    }
    if (tok.startsWith("-c") && tok.length > 2 && !tok.startsWith("--")) {
      return true;
    }
    if (GIT_VALUED_GLOBALS.has(tok)) {
      if (i + 1 >= rest.length) return true;
      i++;
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq > 0) {
        const key = tok.slice(0, eq);
        if (GIT_VALUED_GLOBALS.has(key)) continue;
        return true;
      }
      if (GIT_SAFE_BOOL_FLAGS.has(tok)) continue;
      return true;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      if (GIT_SAFE_BOOL_FLAGS.has(tok)) continue;
      return true;
    }
    return GIT_DISALLOWED_SUBCOMMANDS.has(tok.toLowerCase());
  }
  return false;
}

function checkPython(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") return false;
    if (tok === "-c" || tok.startsWith("-c")) return true;
    if (tok === "-m") {
      const mod = rest[i + 1]?.toLowerCase();
      if (!mod) return true;
      const rootMod = mod.split(".")[0]!;
      return PYTHON_DISALLOWED_MODULES.has(mod) || PYTHON_DISALLOWED_MODULES.has(rootMod);
    }
    if (tok.startsWith("-m") && tok.length > 2) {
      const mod = tok.slice(2).toLowerCase();
      const rootMod = mod.split(".")[0]!;
      return PYTHON_DISALLOWED_MODULES.has(mod) || PYTHON_DISALLOWED_MODULES.has(rootMod);
    }
    if (tok === "-W" || tok === "-X") {
      i++;
      continue;
    }
    if (tok.startsWith("-")) continue;
    return false;
  }
  return false;
}

function checkInlineEval(rest: readonly string[]): boolean {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === "--") return false;
    if (tok === "-e" || tok === "--eval" || tok.startsWith("--eval=") || tok === "-p" || tok === "--print" || tok.startsWith("--print=")) {
      return true;
    }
    if (!tok.startsWith("-")) return false;
  }
  return false;
}

function checkStage(argv: readonly string[], depth: number): boolean {
  if (depth > MAX_UNWRAP_DEPTH) return true;
  let i = 0;
  while (i < argv.length && ENV_ASSIGN_RE.test(argv[i]!)) i++;
  const trimmed = i > 0 ? argv.slice(i) : argv;
  if (trimmed.length === 0) return false;

  const exe = normalizeExeName(trimmed[0]!);
  const rest = trimmed.slice(1);

  if (ALWAYS_DISALLOWED_EXES.has(exe)) return true;

  if (exe === "env") {
    const inner = skipEnvPrefix(trimmed);
    if (!inner || inner.length === 0) return true;
    return checkStage(inner, depth + 1);
  }
  if (exe === "start") {
    const inner = skipStartPrefix(trimmed);
    if (!inner || inner.length === 0) return true;
    return checkStage(inner, depth + 1);
  }
  if (PASS_THROUGH_WRAPPERS.has(exe)) {
    const spec = WRAPPER_SPECS[exe];
    let idx = spec ? skipFlagged(rest, 0, spec) : 0;
    if (exe === "timeout") {
      if (idx >= rest.length) return true;
      idx++;
    }
    const inner = rest.slice(idx);
    if (inner.length === 0) return true;
    return checkStage(inner, depth + 1);
  }

  if (exe === "git") return checkGit(rest);

  if (NPM_EXE_RE.test(exe)) {
    const found = findSubcommand(rest, NPM_EXTRA_VALUE_FLAGS, NPM_SAFE_BOOL_FLAGS);
    if (!found) return true;
    return NPM_DISALLOWED_SUBCOMMANDS.has(found.sub);
  }
  if (PNPM_EXE_RE.test(exe)) {
    const found = findSubcommand(rest, PNPM_EXTRA_VALUE_FLAGS, PNPM_SAFE_BOOL_FLAGS);
    if (!found) return true;
    return PNPM_DISALLOWED_SUBCOMMANDS.has(found.sub);
  }
  if (YARN_EXE_RE.test(exe)) {
    const found = findSubcommand(rest, YARN_EXTRA_VALUE_FLAGS, YARN_SAFE_BOOL_FLAGS);
    if (!found) return true;
    return YARN_DISALLOWED_SUBCOMMANDS.has(found.sub);
  }
  if (BUN_EXE_RE.test(exe)) {
    if (checkInlineEval(rest)) return true;
    const found = findSubcommand(rest, BUN_VALUE_FLAGS, BUN_SAFE_BOOL_FLAGS);
    if (!found) return true;
    return BUN_DISALLOWED_SUBCOMMANDS.has(found.sub);
  }
  if (NODE_EXE_RE.test(exe)) {
    return checkInlineEval(rest);
  }
  if (PIP_EXE_RE.test(exe)) {
    const found = findSubcommand(rest, PIP_VALUE_FLAGS, PIP_SAFE_BOOL_FLAGS);
    if (!found) return true;
    return PIP_DISALLOWED_SUBCOMMANDS.has(found.sub);
  }
  if (exe === "uv") {
    const found = findSubcommand(rest, UV_VALUE_FLAGS, UV_SAFE_BOOL_FLAGS);
    if (!found) return true;
    if (UV_DISALLOWED_SUBCOMMANDS.has(found.sub)) return true;
    if (found.sub === "pip") {
      const pipSub = findSubcommand(rest.slice(found.index + 1), PIP_VALUE_FLAGS, PIP_SAFE_BOOL_FLAGS);
      if (!pipSub) return true;
      return !UV_PIP_SAFE_SUBCOMMANDS.has(pipSub.sub);
    }
    return false;
  }
  if (PYTHON_EXE_RE.test(exe)) return checkPython(rest);

  const pkgKey = DENO_EXE_RE.test(exe) ? "deno" : exe;
  const otherDisallowed = OTHER_PKG_DISALLOWED[pkgKey];
  if (otherDisallowed) {
    const valueFlags = OTHER_PKG_VALUE_FLAGS[pkgKey] ?? new Set<string>();
    const found = findSubcommand(rest, valueFlags, new Set(["-q", "--quiet", "-v", "--verbose"]));
    if (!found) return true;
    return otherDisallowed.has(found.sub);
  }
  if (CARGO_EXE_RE.test(exe)) {
    const found = findSubcommand(rest, CARGO_VALUE_FLAGS, CARGO_SAFE_BOOL_FLAGS);
    if (!found) return true;
    return CARGO_DISALLOWED_SUBCOMMANDS.has(found.sub);
  }
  if (GO_EXE_RE.test(exe)) {
    const found = findSubcommand(rest, GO_VALUE_FLAGS, GO_SAFE_BOOL_FLAGS);
    if (!found) return true;
    return GO_DISALLOWED_SUBCOMMANDS.has(found.sub);
  }
  return false;
}

export function stageIsDisallowed(argv: readonly string[]): boolean {
  return checkStage(argv, 0);
}
