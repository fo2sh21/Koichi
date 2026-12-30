export type ValKind = "number" | "word" | "text" | "path" | "ref" | "script" | "goPkg";
export type PosMode = "none" | "path" | "ref" | "refOrPath" | "word" | "text" | "script" | "echoText" | "patternThenPath" | "goPkg" | "twoPathsFileSrc";

export interface CommandRow {
  readonly exe: string | readonly string[];
  readonly sub?: string | readonly string[];
  readonly exact?: readonly string[];
  readonly prefix?: readonly string[];
  readonly bool?: readonly string[];
  readonly val?: Readonly<Record<string, ValKind>>;
  readonly eq?: readonly string[];
  readonly bareNum?: boolean;
  readonly pos: PosMode;
  readonly minPos?: number;
  readonly maxPos?: number;
  readonly dashDash?: boolean;
  readonly allowUrlInText?: boolean;
  readonly require?: readonly string[];
  readonly runner?: boolean;
}

export const PYTHON_EXES = /^(?:python|py)(?:\d+(?:\.\d+)*)?$/;
export const LIFECYCLE_SCRIPTS: ReadonlySet<string> = new Set([
  "preinstall", "install", "postinstall", "preuninstall", "uninstall", "postuninstall",
  "prepublish", "prepublishonly", "publish", "postpublish", "prepare", "prepack", "postpack",
  "preversion", "version", "postversion", "dependencies",
]);

const GIT_READ_BOOL = ["--stat", "--name-only", "--name-status", "--cached", "--staged", "--oneline", "--graph", "--all", "--decorate", "--no-color", "-p", "--patch", "-w"];
const SEARCH_BOOL = ["-n", "-i", "-l", "-w", "-c", "-F", "-E", "-r", "-v"];
const SEARCH_VAL: Readonly<Record<string, ValKind>> = { "-A": "number", "-B": "number", "-C": "number", "-m": "number", "-g": "text", "-t": "word", "-e": "text" };
const PYTEST_ROW = { bool: ["-q", "-v", "-x", "-s", "--lf", "--ff"], val: { "-k": "text", "-m": "text", "--maxfail": "number", "--tb": "word" } as const, eq: ["--maxfail", "--tb"], pos: "path" as const };
const CARGO_BOOL = ["--release", "--all", "--workspace", "--all-targets", "--all-features", "--offline", "--locked", "-q", "-v"];
const GO_BOOL = ["-v", "-race", "-short"];
const GO_VAL: Readonly<Record<string, ValKind>> = { "-run": "text", "-count": "number", "-timeout": "word" };
const JS_PM = ["npm", "pnpm", "yarn", "bun"];

export const COMMAND_ROWS: readonly CommandRow[] = [
  { exe: ["git", "node", "bun", "cargo", "python", "dotnet"], exact: ["--version"], pos: "none" },
  { exe: "go", exact: ["version"], pos: "none" },

  { exe: "git", prefix: ["--no-pager"], sub: "status", bool: ["-s", "--short", "-b", "--branch", "--porcelain"], pos: "none" },
  { exe: "git", prefix: ["--no-pager"], sub: ["diff", "show", "log"], bool: GIT_READ_BOOL, val: { "-n": "number", "-U": "number" }, bareNum: true, pos: "refOrPath", dashDash: true },
  { exe: "git", prefix: ["--no-pager"], sub: "blame", pos: "path", minPos: 1, maxPos: 1 },
  { exe: "git", prefix: ["--no-pager"], sub: "ls-files", pos: "none" },
  { exe: "git", prefix: ["--no-pager"], sub: "rev-parse", bool: ["--show-toplevel", "--abbrev-ref", "--short", "--verify"], pos: "ref" },
  { exe: "git", prefix: ["--no-pager"], sub: "describe", bool: ["--tags", "--always", "--dirty"], pos: "none" },
  { exe: "git", prefix: ["--no-pager"], sub: "shortlog", bool: ["-s", "-n", "-e"], pos: "none" },
  { exe: "git", prefix: ["--no-pager"], sub: "grep", bool: ["-n", "-i", "-l", "-w", "-c", "-F", "-E"], pos: "patternThenPath", minPos: 1, dashDash: true },
  { exe: "git", prefix: ["--no-pager"], sub: "branch", bool: ["-a", "-r", "-v", "--list", "--show-current"], pos: "none" },
  { exe: "git", prefix: ["--no-pager"], sub: "tag", bool: ["-l", "--list"], pos: "none" },
  { exe: "git", prefix: ["--no-pager"], sub: "add", pos: "path", minPos: 1 },
  { exe: "git", prefix: ["--no-pager"], sub: "switch", val: { "-c": "ref" }, pos: "ref", maxPos: 1 },
  { exe: "git", prefix: ["--no-pager"], sub: "checkout", val: { "-b": "ref" }, require: ["-b"], pos: "none" },

  { exe: JS_PM, sub: "test", exact: ["test"], pos: "none" },
  { exe: JS_PM, sub: "run", pos: "script", minPos: 1, maxPos: 1 },
  { exe: "bun", sub: "test", bool: ["--bail"], val: { "-t": "text", "--timeout": "number" }, eq: ["--timeout"], pos: "path" },
  { exe: ["bun", "node"], runner: true, pos: "none" },
  { exe: "deno", sub: "run", runner: true, pos: "none" },
  { exe: "python", runner: true, pos: "none" },

  { exe: "python", prefix: ["-m"], sub: "pytest", ...PYTEST_ROW },
  { exe: "python", prefix: ["-m"], sub: "unittest", pos: "word" },
  { exe: "python", prefix: ["-m"], sub: "mypy", pos: "path" },
  { exe: "python", prefix: ["-m"], sub: ["ruff", "check"], bool: ["--fix", "--diff"], pos: "path" },
  { exe: "python", prefix: ["-m"], sub: ["ruff", "format"], bool: ["--check", "--diff"], pos: "path" },
  { exe: "python", prefix: ["-m"], sub: "black", bool: ["--check", "--diff"], pos: "path" },

  { exe: "pytest", ...PYTEST_ROW },
  { exe: "mypy", pos: "path" },
  { exe: "ruff", sub: "check", bool: ["--fix", "--diff"], pos: "path" },
  { exe: "ruff", sub: "format", bool: ["--check", "--diff"], pos: "path" },
  { exe: "black", bool: ["--check", "--diff"], pos: "path" },
  { exe: "gofmt", bool: ["-l", "-w"], pos: "path" },
  { exe: "rustfmt", bool: ["--check"], pos: "path" },
  { exe: "eslint", bool: ["--fix"], pos: "path" },
  { exe: "prettier", bool: ["--check", "--write"], pos: "path" },
  { exe: "biome", sub: ["check", "format"], bool: ["--write"], pos: "path" },

  { exe: "tsc", bool: ["--noEmit"], val: { "-p": "path" }, require: ["--noEmit"], pos: "none" },
  { exe: "vitest", sub: "run", val: { "-t": "text" }, pos: "path" },
  { exe: "jest", val: { "-t": "text" }, pos: "path" },
  { exe: "mocha", val: { "-g": "text" }, pos: "path" },

  { exe: "cargo", sub: "fmt", bool: [...CARGO_BOOL, "--check"], val: { "-p": "word" }, pos: "none" },
  { exe: "cargo", sub: "test", bool: CARGO_BOOL, val: { "-p": "word" }, pos: "word", maxPos: 1 },
  { exe: "cargo", sub: ["build", "check", "clippy", "doc", "bench"], bool: CARGO_BOOL, val: { "-p": "word" }, pos: "none" },
  { exe: "go", sub: ["build", "test", "vet", "fmt"], bool: GO_BOOL, val: GO_VAL, eq: ["-run", "-count", "-timeout"], pos: "goPkg" },
  { exe: "dotnet", sub: ["build", "test"], bool: ["--no-restore", "--nologo"], val: { "-c": "word", "--configuration": "word" }, require: ["--no-restore"], pos: "path", maxPos: 1 },
  { exe: "make", bool: ["-k", "-s", "-n"], val: { "-j": "number", "--jobs": "number" }, eq: ["--jobs"], pos: "word" },

  { exe: "ls", bool: ["-l", "-a", "-h", "-t", "-r", "-R"], pos: "path" },
  { exe: "cat", bool: ["-n"], pos: "path" },
  { exe: ["head", "tail"], val: { "-n": "number" }, bareNum: true, pos: "path" },
  { exe: "wc", bool: ["-l", "-w", "-c"], pos: "path" },
  { exe: "uniq", pos: "path", maxPos: 1 },
  { exe: "sort", bool: ["-n", "-r", "-u"], val: { "-k": "number" }, pos: "path" },
  { exe: ["grep", "rg"], bool: SEARCH_BOOL, val: SEARCH_VAL, pos: "patternThenPath", minPos: 1, dashDash: true, allowUrlInText: true },
  { exe: "pwd", pos: "none" },
  { exe: "echo", pos: "echoText" },
  { exe: "mkdir", bool: ["-p"], pos: "path", minPos: 1 },
  { exe: "touch", pos: "path", minPos: 1 },
  { exe: ["cp", "mv"], pos: "twoPathsFileSrc", minPos: 2, maxPos: 2 },
];
