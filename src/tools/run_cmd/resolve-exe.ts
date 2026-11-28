import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { containedIn, norm, rootRealOf } from "../contracts.ts";

export type ExeResolution =
  | { kind: "file"; path: string }
  | { kind: "node-shim"; script: string }
  | { kind: "refused"; reason: string };

export interface ResolveExeOpts {
  projectRoot: string;
  env: Record<string, string | undefined>;
}

const FILE_TOOLS = "read_file, list_dir, write_file, move_path or delete_path";

const BUILTIN_HINTS: Readonly<Record<string, string>> = {
  cd: "pass cwd to run_cmd or list the directory with list_dir",
  pushd: "pass cwd to run_cmd or list the directory with list_dir",
  popd: "pass cwd to run_cmd or list the directory with list_dir",
  echo: "use write_file instead",
  dir: "use list_dir instead",
  type: "use read_file instead",
  copy: "use move_path instead",
  move: "use move_path instead",
  ren: "use move_path instead",
  del: "use delete_path instead",
  erase: "use delete_path instead",
  mkdir: "use write_file instead",
  md: "use write_file instead",
  rmdir: "use delete_path instead",
  rd: "use delete_path instead",
  set: `use ${FILE_TOOLS} instead`,
  export: `use ${FILE_TOOLS} instead`,
  cls: `use ${FILE_TOOLS} instead`,
  source: `use ${FILE_TOOLS} instead`,
  alias: `use ${FILE_TOOLS} instead`,
};

const DEFAULT_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"];
const SHIM_TARGET = /"([^"\r\n]*?\.(?:js|mjs|cjs))"/g;
const SHIM_SET = /^\s*SET\s+"([A-Za-z_][A-Za-z0-9_]*)=([^"\r\n]*)"/gim;

function envValue(env: Record<string, string | undefined>, key: string): string | undefined {
  if (process.platform === "win32") {
    const want = key.toUpperCase();
    for (const k of Object.keys(env)) {
      if (k.toUpperCase() === want) return env[k];
    }
    return undefined;
  }
  return env[key];
}

function pathextList(raw: string | undefined): string[] {
  if (raw !== undefined) {
    const list = raw
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.startsWith("."));
    if (list.length > 0) return list;
  }
  return [...DEFAULT_PATHEXT];
}

function batchRefused(name: string): ExeResolution {
  return { kind: "refused", reason: `${name} is a batch file and cannot run without cmd.exe` };
}

function resolveShim(name: string, shimPath: string): ExeResolution {
  let text: string;
  try {
    text = readFileSync(shimPath, "utf8");
  } catch {
    return batchRefused(name);
  }
  if (text.includes("\0")) return batchRefused(name);
  const dir = dirname(shimPath);
  const dp0 = (s: string) => s.replace(/%~dp0%/gi, dir + sep).replace(/%dp0%/gi, dir + sep).replace(/%~dp0/gi, dir + sep);
  const vars = new Map<string, string>();
  for (const sm of text.matchAll(SHIM_SET)) {
    const key = sm[1]!.toUpperCase();
    if (!vars.has(key)) vars.set(key, dp0(sm[2]!));
  }
  const lines = text.split(/\r?\n/);
  const runLines = lines.filter((l) => l.includes("%*") && !/^\s*SET\s/i.test(l));
  const quoted = [...runLines, ...lines.filter((l) => !/^\s*SET\s/i.test(l))].join("\n");
  const scan = quoted.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, v: string) => vars.get(v.toUpperCase()) ?? whole);
  SHIM_TARGET.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SHIM_TARGET.exec(scan)) !== null) {
    const expanded = dp0(m[1]!);
    if (/%[^%]*%/.test(expanded)) continue;
    const abs = resolve(dir, expanded);
    if (!/\.(js|mjs|cjs)$/i.test(abs)) continue;
    try {
      if (statSync(abs).isFile()) return { kind: "node-shim", script: abs };
    } catch {
      continue;
    }
  }
  return batchRefused(name);
}

export function childPathSeparatorRefused(name: string): string {
  return `${name} must be a bare command name without a path separator (run project scripts through their runner, for example bun run <script>)`;
}

export function isShellBuiltin(name: string): boolean {
  return name.toLowerCase() in BUILTIN_HINTS;
}

export function resolveExecutable(name: string, opts: ResolveExeOpts): ExeResolution {
  if (name.includes("/") || name.includes("\\")) {
    return { kind: "refused", reason: childPathSeparatorRefused(name) };
  }
  if (name.length === 0) return { kind: "refused", reason: "command not found: (empty)" };
  const hint = BUILTIN_HINTS[name.toLowerCase()];
  if (hint !== undefined) {
    return { kind: "refused", reason: `${name} is a shell builtin and cannot run without a shell; ${hint}` };
  }
  const pathVal = envValue(opts.env, "PATH") ?? "";
  const delim = process.platform === "win32" ? ";" : ":";
  const exts = process.platform === "win32" ? pathextList(envValue(opts.env, "PATHEXT")) : [""];
  const rootReal = rootRealOf(opts.projectRoot) ?? resolve(opts.projectRoot);
  const cwdReal = norm(resolve(process.cwd()));
  const lowered = name.toLowerCase();
  for (const rawEntry of pathVal.split(delim)) {
    const entry = rawEntry.trim().replace(/^"+|"+$/g, "");
    if (entry.length === 0 || !isAbsolute(entry)) continue;
    if (norm(resolve(entry)) === cwdReal) continue;
    let entryReal = entry;
    try {
      entryReal = realpathSync.native(entry);
    } catch {
      entryReal = entry;
    }
    if (norm(entryReal) === norm(rootReal) || containedIn(rootReal, entryReal)) continue;
    const hasExt = exts.some((ext) => ext.length > 0 && lowered.endsWith(ext.toLowerCase()));
    const candidates = process.platform !== "win32" || hasExt ? [name] : [];
    for (const ext of exts) {
      if (ext.length > 0 && !lowered.endsWith(ext.toLowerCase())) candidates.push(name + ext);
    }
    for (const cand of candidates) {
      const abs = join(entry, cand);
      try {
        if (!statSync(abs).isFile()) continue;
      } catch {
        continue;
      }
      if (/\.(cmd|bat)$/i.test(abs)) return resolveShim(name, abs);
      return { kind: "file", path: abs };
    }
  }
  return { kind: "refused", reason: `command not found: ${name}` };
}
