// PSMODULEPATH: without it Windows PowerShell 5.1 can hang at startup (seen on GitHub windows runners).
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
  "PSMODULEPATH",
  "KOICHI_INSIDE",
]);

export function childEnv(
  _projectRoot: string,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const win = process.platform === "win32";
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    const key = win ? k.toUpperCase() : k;
    if (!ALLOW.has(key) || seen.has(key)) continue;
    seen.add(key);
    out[k] = v;
  }
  out["TERM"] = "dumb";
  out["NO_COLOR"] = "1";
  out["GIT_TERMINAL_PROMPT"] = "0";
  return out;
}

export function scratchChildEnv(ctx: { scratchDir?: string }): Record<string, string> {
  if (!ctx.scratchDir) return {};
  if (process.platform === "win32") {
    return { KOICHI_SCRATCH: ctx.scratchDir, TMP: ctx.scratchDir, TEMP: ctx.scratchDir };
  }
  return { KOICHI_SCRATCH: ctx.scratchDir, TMPDIR: ctx.scratchDir };
}
