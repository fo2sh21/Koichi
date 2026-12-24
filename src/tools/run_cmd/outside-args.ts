import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isHarnessCli } from "./channel-deny.ts";
import { isVercelExe } from "./vercel.ts";

// Git and gh have their own path rules; the rest only print or test what they are given.
const PATHS_ARE_HANDLED = new Set(["git", "gh", "echo", "printf", "cd", "test", "[", "basename", "dirname", "realpath", "readlink", "true", "false", "sleep", "export", "set"]);

const OWN_CLI = resolve(import.meta.dirname, "..", "..", "runtime", "cli.ts");

/** Drops what channel-deny.ts already judged: this install's own cli.ts and the state dir handed to it. */
function withoutOwnCli(argv: readonly string[]): readonly string[] {
  if (!isHarnessCli(argv)) return argv;
  const same = (a: string): boolean => (process.platform === "win32" ? resolve(a).toLowerCase() === OWN_CLI.toLowerCase() : resolve(a) === OWN_CLI);
  if (!/(^|[\\/])koichi(\.\w+)?$/i.test(argv[0]!) && !same(argv[1] ?? "")) return argv;
  return argv.filter((a, i) => !(i === 1 && same(a)) && !a.startsWith("--state-dir=") && argv[i - 1] !== "--state-dir");
}

const looksLikePath = (text: string): boolean => {
  if (text.length > 1024 || /[\n;`"'*|<>]|:\/\//.test(text)) return false;
  if (/^\/dev\/(null|std(in|out|err)|tty)$/.test(text)) return false;
  // `/add` or `/F` is a Windows switch unless something by that name exists.
  if (/^\/[^/\\]*$/.test(text)) return text.length > 2 && existsSync(text);
  return /[\\/]/.test(text) || text === ".." || text === "~";
};

/** Arguments that name a path, for programs whose arguments Koichi has no parser for. */
export function unparsedPathArgs(exe: string, argv: readonly string[]): string[] {
  if (PATHS_ARE_HANDLED.has(exe) || isVercelExe(exe)) return [];
  const out: string[] = [];
  for (const arg of withoutOwnCli(argv).slice(1)) {
    const attached = /^-[A-Za-z]([\\/~.].*|[A-Za-z]:[\\/].*)$/.exec(arg)?.[1];
    const value = attached ?? (/^-|^\w+=/.test(arg) ? arg.slice(arg.indexOf("=") + 1 || arg.length) : arg);
    if (looksLikePath(value)) out.push(/^~(?=$|[\\/])/.test(value) ? join(homedir(), value.slice(1)) : value);
  }
  return out;
}
