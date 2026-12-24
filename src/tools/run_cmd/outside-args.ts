import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isVercelExe } from "./vercel.ts";

// Git and gh have their own path rules; the rest only print or test what they are given.
const PATHS_ARE_HANDLED = new Set(["git", "gh", "echo", "printf", "cd", "test", "[", "basename", "dirname", "realpath", "readlink", "true", "false", "sleep", "export", "set"]);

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
  for (const arg of argv.slice(1)) {
    const attached = /^-[A-Za-z]([\\/~.].*|[A-Za-z]:[\\/].*)$/.exec(arg)?.[1];
    const value = attached ?? (/^-|^\w+=/.test(arg) ? arg.slice(arg.indexOf("=") + 1 || arg.length) : arg);
    if (looksLikePath(value)) out.push(/^~(?=$|[\\/])/.test(value) ? join(homedir(), value.slice(1)) : value);
  }
  return out;
}
