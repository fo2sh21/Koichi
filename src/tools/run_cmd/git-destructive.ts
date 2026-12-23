import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { exeBaseOf, GIT_VALUED_GLOBALS } from "./table.ts";

function shortFlagHas(args: readonly string[], ch: string): boolean {
  return args.some((a) => /^-[A-Za-z]+$/.test(a) && a.includes(ch));
}

function positionals(args: readonly string[], valued: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") return [...out, ...args.slice(i + 1)];
    if (valued.has(a)) {
      i += 1;
      continue;
    }
    if (!a.startsWith("-")) out.push(a);
  }
  return out;
}

const CHECKOUT_VALUED = new Set(["-b", "-B", "--orphan", "--conflict", "--pathspec-from-file"]);
const CHECKOUT_FORCE = new Set(["-f", "--force", "-B", "--ours", "--theirs", "-p", "--patch", "--pathspec-from-file", "-m", "--merge"]);

function checkoutDestroys(args: readonly string[], gitCwd: string): boolean {
  if (args.includes("--") || args.some((a) => CHECKOUT_FORCE.has(a) || a.startsWith("--pathspec-from-file="))) return true;
  if (args.some((a) => a === "-b" || a === "--orphan")) return false;
  const pos = positionals(args, CHECKOUT_VALUED);
  if (pos.length > 1) return true;
  const only = pos[0];
  if (only === undefined || only === "-") return false;
  return existsSync(isAbsolute(only) ? only : resolve(gitCwd, only));
}

function stashDestroys(args: readonly string[]): boolean {
  const sub = args.find((a) => !a.startsWith("-"));
  return sub === "drop" || sub === "clear";
}

function branchDestroys(args: readonly string[]): boolean {
  if (args.includes("--force") || args.includes("-f")) return true;
  if (shortFlagHas(args, "D") || shortFlagHas(args, "M") || shortFlagHas(args, "C")) return true;
  return false;
}

function restoreDestroys(args: readonly string[]): boolean {
  const staged = args.includes("--staged") || shortFlagHas(args, "S");
  const worktree = args.includes("--worktree") || shortFlagHas(args, "W");
  return !staged || worktree;
}

const PUSH_OVERWRITES = /^(--(force|de|m|pru)|[+:].)/;

function pushDestroys(args: readonly string[]): boolean {
  return args.some((a) => PUSH_OVERWRITES.test(a)) || shortFlagHas(args, "f") || shortFlagHas(args, "d");
}

function subDestroys(sub: string, args: readonly string[], gitCwd: string): boolean {
  switch (sub) {
    case "reset":
      return args.some((a) => a === "--hard" || a === "--merge" || a === "--keep");
    case "checkout":
      return checkoutDestroys(args, gitCwd);
    case "switch":
      return args.some((a) => a === "-f" || a === "--force" || a === "--discard-changes" || a === "-C" || a === "--force-create");
    case "restore":
      return restoreDestroys(args);
    case "clean":
      return !args.includes("-n") && !args.includes("--dry-run") && !shortFlagHas(args, "n") && (args.includes("--force") || shortFlagHas(args, "f"));
    case "stash":
      return stashDestroys(args);
    case "branch":
      return branchDestroys(args);
    case "rebase":
      return true;
    case "push":
    case "send-pack":
    case "http-push":
      return pushDestroys(args);
    default:
      return false;
  }
}

export function gitDestroysWork(argv: readonly string[], cwdAbs: string): boolean {
  if (argv.length === 0 || exeBaseOf(argv[0]!) !== "git") return false;
  let gitCwd = cwdAbs;
  let i = 1;
  while (i < argv.length) {
    const a = argv[i]!;
    if (a === "--") return false;
    if (GIT_VALUED_GLOBALS.has(a)) {
      if (a === "-C" && argv[i + 1] !== undefined) gitCwd = resolve(gitCwd, argv[i + 1]!);
      i += 2;
      continue;
    }
    if (a.startsWith("-")) {
      i += 1;
      continue;
    }
    return subDestroys(a, argv.slice(i + 1), gitCwd);
  }
  return false;
}
