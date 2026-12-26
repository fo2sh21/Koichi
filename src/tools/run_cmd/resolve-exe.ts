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
const SHIM_SET = /^\s*SET\s+"([A-Za-z_][A-Za-z0-9_]*)=([^"\r\n]*)"/gim;
const SHIM_JS = /\.(?:js|mjs|cjs)$/i;
const PRELOAD_FLAGS = new Set(["--require", "-r", "--import", "--loader", "--experimental-loader"]);

function splitCommands(line: string): string[] {
  const commands: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') quoted = !quoted;
    if (!quoted && (ch === "&" || ch === "|")) {
      if (line[i + 1] === ch) i++;
      commands.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  commands.push(cur);
  return commands;
}

function splitCommandLine(line: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let quoted = false;
  let started = false;
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted;
      started = true;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (started) {
        tokens.push(cur);
        cur = "";
        started = false;
      }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (quoted) return null;
  if (started) tokens.push(cur);
  return tokens;
}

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
  const tryScript = (token: string): ExeResolution | null => {
    if (!SHIM_JS.test(token) || /%[^%]*%/.test(token)) return null;
    const abs = resolve(dir, token);
    if (!SHIM_JS.test(abs)) return null;
    try {
      if (statSync(abs).isFile()) return { kind: "node-shim", script: abs };
    } catch {}
    return null;
  };
  for (const line of lines) {
    if (!line.includes("%*") || /^\s*SET\s/i.test(line)) continue;
    for (const command of splitCommands(line)) {
      if (!command.includes("%*")) continue;
      const rawTokens = splitCommandLine(command);
      if (rawTokens === null) continue;
      const tokens: string[] = [];
      for (const raw of rawTokens) {
        let token = raw.startsWith("@") ? raw.replace(/^@+/, "") : raw;
        if (token.length === 0 || token === "%*" || token === "(" || token === ")" || token === "&" || token === "&&" || token === "|" || token === "||") continue;
        token = token.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, v: string) => vars.get(v.toUpperCase()) ?? whole);
        tokens.push(dp0(token));
      }
      if (tokens.length === 0) continue;
      const first = tokens[0]!;
      if (SHIM_JS.test(first)) {
        const direct = tryScript(first);
        if (direct !== null) return direct;
      }
      let i = 1;
      while (i < tokens.length) {
        const token = tokens[i]!;
        if (token === "--") {
          const rest = tokens[i + 1];
          if (rest !== undefined) {
            const chosen = tryScript(rest);
            if (chosen !== null) return chosen;
          }
          break;
        }
        if (token.startsWith("-")) {
          if (PRELOAD_FLAGS.has(token)) {
            i += 2;
            continue;
          }
          if (!token.includes("=")) {
            const next = tokens[i + 1];
            if (next !== undefined && !next.startsWith("-")) {
              const chosen = tryScript(next);
              if (chosen !== null) return chosen;
              i += 2;
              continue;
            }
          }
          i += 1;
          continue;
        }
        const chosen = tryScript(token);
        if (chosen !== null) return chosen;
        break;
      }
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
