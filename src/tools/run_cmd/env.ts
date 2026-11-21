import { dirname, resolve } from "node:path";

const ALLOW = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LANG",
  "LC_ALL",
]);

export function childEnv(
  projectRoot: string,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const win = process.platform === "win32";
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (!ALLOW.has(win ? k.toUpperCase() : k)) continue;
    if (out[k] === undefined) out[k] = v;
  }
  out["TERM"] = "dumb";
  out["NO_COLOR"] = "1";
  out["GIT_TERMINAL_PROMPT"] = "0";
  out["GIT_CEILING_DIRECTORIES"] = dirname(resolve(projectRoot));
  return out;
}
