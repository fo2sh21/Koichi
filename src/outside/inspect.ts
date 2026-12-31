import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, resolve } from "node:path";
import { TextDecoder } from "node:util";
import { sha256Hex } from "../core/state-dir.ts";
import { containedIn } from "../tools/contracts.ts";
import { mapMsysWinPath } from "../tools/path-policy.ts";
import { resolveNodeBin } from "../tools/run_cmd/node-bin.ts";
import { resolveExecutable } from "../tools/run_cmd/resolve-exe.ts";
import { fileUrlPath, hashFile, hashFolder, isFileUrl, MAX_PROJECT_FILE_BYTES, namedPath, type NamedPath } from "./files.ts";
import { OutsideItemError, type OutsideItem } from "./item.ts";
import { packagesOf, programName, shownPackageSpec } from "./packages.ts";

export interface ItemStart {
  readonly file: string;
  readonly args: readonly string[];
}

export interface Inspected {
  /** Changes with any part of the definition and with any byte of a file it names. */
  readonly hash: string;
  /** Changes only with the definition and the files that hold its code. */
  readonly codeHash?: string;
  /** One hash per part, never the value itself, so that a later card can name what changed. */
  readonly parts: Readonly<Record<string, string>>;
  readonly pins: readonly string[];
  readonly warnings: readonly string[];
  /** Data files a user's own MCP server names, which may change without a new yes. */
  readonly dataFiles?: readonly string[];
  /** The exact program and arguments that were hashed; set for programs only. */
  readonly start?: ItemStart;
  /** The exact text hashed for a script item, read once. */
  readonly scriptText?: string;
}

export interface InspectOptions {
  /** The folder of the running session, whose programs a bare name must never find. */
  readonly projectRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Only for checks of a running program, which read `codeHash` alone: data files are skipped. Starts never pass this. */
  readonly codeFileCache?: Map<string, { signature: string; digest: string }>;
}

type DigestCache = NonNullable<InspectOptions["codeFileCache"]>;
const CODE_CACHE_LIMIT = 10_000;

function cachedDigest(abs: string, label: string, maxBytes: number | undefined, cache: DigestCache | undefined): string {
  if (!cache) return hashFile(abs, maxBytes, label);
  const st = statSync(abs, { bigint: true });
  const signature = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const hit = cache.get(abs);
  if (hit?.signature === signature) return hit.digest;
  if (cache.size >= CODE_CACHE_LIMIT) cache.clear();
  const digest = hashFile(abs, maxBytes, label);
  cache.set(abs, { signature, digest });
  return digest;
}

const INTERPRETER = /^(?:node|bun|deno|ruby|perl|php|java|pythonw?[\d.]*t?|py|bash|sh|zsh|pwsh|powershell|tsx|ts-node)$/;
const NODE_SCRIPT = /\.[cm]?js$/i;
// A program can load a script, library or settings file named anywhere in its arguments, so these never count as data.
const CODE_FILE = /\.(?:[cm]?[jt]sx?|py[wzco]?|rb|pl|pm|php|lua|sh|bash|zsh|fish|ps[md]?1|bat|cmd|com|exe|dll|so|dylib|node|wasm|jar|war|class|whl|ya?ml|toml|ini|conf|cfg|env|vbs|vbe|wsf|wsh|hta|scr|awk|tcl|reg|npmrc|pypirc|gitconfig|pyd|pth|jse|sct|wsc|cpl|pif|msi|msc|rbw|cgi)$|\.so\.[\d.]+$|(?:^|[\\/])\.env[^\\/]*$/i;

function startsWithShebang(abs: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(abs, "r");
    const head = Buffer.alloc(2);
    return readSync(fd, head, 0, 2, 0) === 2 && head.toString("latin1") === "#!";
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isCodeFile(abs: string): boolean {
  if (CODE_FILE.test(abs) || startsWithShebang(abs)) return true;
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return false;
  }
  return real !== abs && (CODE_FILE.test(real) || startsWithShebang(real));
}
const REQUIRE_PREFIX = /^(?:--require|-r)=?$/;
const REQUIRE_WORD = /^(?:--require|-r)$/;
const VALUE_FLAG = /^(?:-c|-r|-I|-M|-W|-X|-C|-m|-jar|--require|--import|--loader|--experimental-loader|--preload|--config|--experimental-config-file|--import-map|--env-file|--env-file-if-exists|--conditions|--inspect-port|--inspect-brk|--title|--redirect-warnings|--openssl-config|--tls-cipher-list|--disable-warning|--max-http-header-size|--cpu-prof-dir|--heap-prof-dir|--report-dir|--report-filename|--diagnostic-dir|--localstorage-file|--test-reporter|--test-name-pattern|--cwd|--from|--with|--with-requirements|--directory|--class-path|--module-path|--add-modules|--add-exports|--add-opens|--location|--cert|--seed|--v8-flags|--log-level|--ext|--lock|--watcher|--root|--include|--exclude|--entrypoint|--outfile|--outdir|--target|--format|--sourcemap|--tsconfig|--packages|--port|--hostname|--envfile)$/i;
const TS_NODE_VALUE_FLAGS = new Set(["--project", "-P", "--compiler-options", "-O", "--ignore"]);

function isInlineFlag(program: string, arg: string): boolean {
  if (program === "node" || program === "bun") return arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print";
  if (/^(?:pythonw?[\d.]*t?|py)$/.test(program)) return arg === "-c" || arg === "-m";
  if (program === "ruby" || program === "perl") return arg === "-e" || arg === "-E";
  return program === "php" && arg === "-r";
}

const UV_VALUE_FLAG = /^(?:-[piPfCw]|--(?:python|python-platform|index|default-index|index-url|extra-index-url|find-links|index-strategy|keyring-provider|extra|no-extra|group|no-group|only-group|package|project|with-editable|refresh-package|reinstall-package|upgrade-package|no-build-package|no-binary-package|no-build-isolation-package|resolution|prerelease|fork-strategy|exclude-newer|link-mode|cache-dir|config-file|config-setting|color|allow-insecure-host))$/;

function uvScriptArg(args: readonly string[]): string | undefined {
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") return args[i + 1];
    if (arg === "-m" || arg === "--module") return undefined;
    if (arg.startsWith("-") && arg.length > 1) {
      if (UV_VALUE_FLAG.test(arg) || VALUE_FLAG.test(arg)) i++;
      continue;
    }
    return arg;
  }
  return undefined;
}
const PACKAGE_SCHEME = /^(?:npm|jsr|github|gitlab|bitbucket|git\+|https?|workspace|catalog|patch|portal|link):/i;
const LOADER_ENV_NAMES = new Set([
  "NODE_OPTIONS", "NODE_PATH",
  "BUN_OPTIONS",
  "DENO_DIR", "DENO_IMPORT_MAP",
  "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME",
  "RUBYOPT", "RUBYLIB",
  "PERL5OPT", "PERL5LIB", "PERL5DB",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "CLASSPATH",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "LD_AUDIT",
  "PATH", "PATHEXT", "COMSPEC",
  "BASH_ENV",
  "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "GIT_SSH", "GIT_SSH_COMMAND", "GIT_ASKPASS", "GIT_EXEC_PATH", "GIT_PAGER", "GIT_CORE_PAGER",
  "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_EXTERNAL_DIFF", "GIT_TEMPLATE_DIR", "GIT_PROXY_COMMAND", "GIT_HOOKS_PATH",
]);
const LOADER_ENV_PREFIX = /^(?:BUN_CONFIG_|NPM_CONFIG_|YARN_|PNPM_|UV_|PIP_|DYLD_|GIT_CONFIG_|COREPACK_|DENO_.*(?:CONFIG|IMPORT_MAP|PRELOAD))/;
const isLoaderEnv = (name: string): boolean => {
  const upper = name.toUpperCase();
  return LOADER_ENV_NAMES.has(upper) || LOADER_ENV_PREFIX.test(upper);
};
const GENERAL_FOLDER_ENV_NAMES = new Set([
  "PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "PYTHONHOME", "DENO_DIR",
]);
const isGeneralFolderEnv = (name: string): boolean => {
  const upper = name.toUpperCase();
  return GENERAL_FOLDER_ENV_NAMES.has(upper) || (LOADER_ENV_PREFIX.test(upper) && !upper.startsWith("DYLD_"));
};
const isPathStart = (text: string): boolean => /^\.{1,2}(?:[\\/]|$)/.test(text) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(text) || isAbsolute(text) || isFileUrl(text);
const isRunner = (command: string, args: readonly string[]): boolean => packagesOf(command, args).type === "packages";

function candidateExists(cand: string, projectRoot: string | undefined): boolean {
  let target = cand;
  if (isFileUrl(cand)) {
    try {
      target = fileUrlPath(cand);
    } catch {
      return false;
    }
  }
  const abs = isAbsolute(target) ? resolve(target) : projectRoot ? resolve(projectRoot, target) : null;
  if (!abs) return false;
  try {
    return existsSync(abs);
  } catch {
    return false;
  }
}

function hasUvScriptDependencies(abs: string): boolean {
  if (statSync(abs).size > MAX_PROJECT_FILE_BYTES) return false;
  const text = readFileSync(abs, "utf8");
  for (const match of text.matchAll(/^# \/\/\/ script[ \t]*\r?\n([\s\S]*?)^# \/\/\/[ \t]*$/gm)) {
    const body = match[1]!
      .split(/\r?\n/)
      .map((line) => line.replace(/^# ?/, ""))
      .join("\n");
    const deps = /^\s*dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(body);
    if (deps) {
      if (deps[1]!.replace(/#[^\n]*/g, "").replace(/[\s,]/g, "").length > 0) return true;
    } else if (/^\s*dependencies\s*=/m.test(body)) {
      return true;
    }
  }
  return false;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

interface EnvToken {
  readonly text: string;
  readonly quoted: boolean;
}

function tokenizeEnvValue(value: string): { tokens: EnvToken[]; unclosed: boolean } {
  const tokens: EnvToken[] = [];
  let cur = "";
  let inQuote: '"' | "'" | null = null;
  let hasToken = false;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (inQuote !== null) {
      if (ch === "\\" && inQuote === '"' && i + 1 < value.length && (value[i + 1] === '"' || value[i + 1] === "\\")) {
        cur += value[i + 1]!;
        i++;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < value.length && (value[i + 1] === '"' || value[i + 1] === "'")) {
      cur += value[i + 1]!;
      i++;
      hasToken = true;
      continue;
    }
    if (ch === '"' || (ch === "'" && !(isWordChar(value[i - 1]) && isWordChar(value[i + 1])))) {
      inQuote = ch;
      hasToken = true;
      quoted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push({ text: cur, quoted });
        cur = "";
        hasToken = false;
        quoted = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push({ text: cur, quoted });
  return { tokens, unclosed: inQuote !== null };
}

function envCandidates(value: string): { paths: string[]; unclosed: boolean } {
  const out = new Set<string>();
  const add = (raw: string, depth: number, quoted = false): void => {
    const trimmed = raw.trim();
    const t = trimmed.replace(/^(['"])(.*)\1$/, "$2");
    if (!t) return;
    const wasQuoted = quoted || t !== trimmed;
    if (t.includes(";") && !isFileUrl(t)) {
      for (const part of t.split(";")) if (part !== t) add(part, depth);
      if (!wasQuoted) return;
    } else if (process.platform !== "win32" && t.includes(":") && !/:\/\//.test(t) && !isFileUrl(t)) {
      for (const part of t.split(":")) if (part !== t) add(part, depth);
      if (!wasQuoted) return;
    }
    out.add(t);
    if (depth < 1 && (t.includes('"') || t.includes("'"))) {
      for (const token of tokenizeEnvValue(t).tokens) if (token.text !== t) add(token.text, depth + 1, token.quoted);
    }
    const eq = t.indexOf("=");
    if (eq > 0 && eq < t.length - 1) add(t.slice(eq + 1), depth, wasQuoted);
    const glued = /^-[A-Za-z](.+)$/.exec(t);
    if (glued && isPathStart(glued[1]!)) add(glued[1]!, depth, wasQuoted);
  };
  add(value, 1);
  const { tokens, unclosed } = tokenizeEnvValue(value);
  for (const word of value.split(/\s+/)) add(word, 0);
  for (const token of tokens) add(token.text, 0, token.quoted);
  return { paths: [...out], unclosed };
}

function requirePath(value: string, projectRoot: string | undefined): NamedPath | null {
  if (isFileUrl(value)) return null;
  const bare = projectRoot !== undefined && !isAbsolute(value) && !/^\.{1,2}(?:[\\/]|$)/.test(value);
  const base = bare ? `./${value}` : value;
  const candidates = /\.[cm]?js$/i.test(value) ? [base] : [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`];
  for (const cand of candidates) {
    const found = namedPath(cand, projectRoot);
    if (found?.state === "file") return found;
  }
  return null;
}

function splitArg(arg: string, prev: string | undefined, projectRoot: string | undefined): { prefix: string; value: string; path: NamedPath | null } {
  const eq = /^(--?[^=\\/]+=)(.+)$/.exec(arg);
  if (eq) {
    const [, prefix, value] = eq;
    let path = namedPath(value!, projectRoot);
    if (REQUIRE_PREFIX.test(prefix!) && (!path || path.state === "missing")) path = requirePath(value!, projectRoot) ?? path;
    return { prefix: prefix!, value: value!, path };
  }
  const glued = /^(-[A-Za-z])(.+)$/.exec(arg);
  if (glued) {
    const [, prefix, value] = glued;
    let path = namedPath(value!, projectRoot);
    const isReq = prefix === "-r";
    if (isReq && (!path || path.state === "missing")) path = requirePath(value!, projectRoot) ?? path;
    if (isPathStart(value!) || (path && path.state !== "missing")) {
      return { prefix: prefix!, value: value!, path };
    }
  }
  let path = namedPath(arg, projectRoot);
  if (prev && REQUIRE_WORD.test(prev) && (!path || path.state === "missing")) path = requirePath(arg, projectRoot) ?? path;
  return { prefix: "", value: arg, path };
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

function checkPackages(item: OutsideItem, command: string, args: readonly string[]): { pins: string[]; warnings: string[] } {
  const use = packagesOf(command, args);
  if (use.type === "none") return { pins: [], warnings: [] };
  const problem =
    use.type === "unclear"
      ? shownPackageSpec(use.reason)
      : use.loose.length > 0
        ? `${use.loose.map(shownPackageSpec).join(", ")} has no exact version`
        : null;
  if (problem && item.layer !== "user") throw new OutsideItemError(`${problem}; a project item must name one`);
  return {
    pins: use.type === "packages" ? use.specs.map((s) => `package ${shownPackageSpec(s)}`) : [],
    warnings: problem ? [`${problem}, so what runs can change without a new question`] : [],
  };
}

/** The environment with every PATH entry inside one of the folders taken out, so no program in them can be found by name. */
export function envWithoutRoots(env: NodeJS.ProcessEnv, roots: readonly string[]): NodeJS.ProcessEnv {
  if (roots.length === 0) return env;
  const reals = roots.map((root) => {
    try {
      return realpathSync.native(root);
    } catch {
      return resolve(root);
    }
  });
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(out)) {
    if (process.platform === "win32" ? key.toUpperCase() !== "PATH" : key !== "PATH") continue;
    const raw = out[key];
    if (raw === undefined) continue;
    out[key] = raw
      .split(delimiter)
      .filter((rawEntry) => {
        const entry = mapMsysWinPath(rawEntry.trim().replace(/^"+|"+$/g, ""));
        if (!entry || !isAbsolute(entry)) return false;
        let entryReal = entry;
        try {
          entryReal = realpathSync.native(entry);
        } catch {
          entryReal = resolve(entry);
        }
        return !reals.some((root) => containedIn(root, entryReal));
      })
      .join(delimiter);
  }
  return out;
}

function resolveProgram(command: string, item: OutsideItem, opts: InspectOptions): { file: string; before: string[]; named: NamedPath | null; hashed: string } {
  const env = envWithoutRoots(opts.env ?? process.env, item.projectRoot ? [item.projectRoot] : []);
  if (!/[\\/]/.test(command)) {
    const found = resolveExecutable(command, { projectRoot: opts.projectRoot, env });
    if (found.kind === "refused") throw new OutsideItemError(found.reason);
    if (found.kind === "file") return { file: found.path, before: [], named: null, hashed: found.path };
    return { ...nodeScript(found.script, opts, env), named: null, hashed: found.script };
  }
  const named = namedPath(command, item.projectRoot);
  if (!named || named.state !== "file") throw new OutsideItemError(`the program ${command} was not found`);
  if (/\.(?:cmd|bat|ps1)$/i.test(named.abs)) throw new OutsideItemError(`${command} is a shell script; name the program it starts`);
  return { ...(NODE_SCRIPT.test(named.abs) ? nodeScript(named.abs, opts, env) : { file: named.abs, before: [] }), named, hashed: named.abs };
}

function nodeScript(script: string, opts: InspectOptions, env: NodeJS.ProcessEnv): { file: string; before: string[] } {
  const node = resolveNodeBin(opts.projectRoot, env);
  if (!node.ok) throw new OutsideItemError("node was not found");
  return { file: node.file, before: [script] };
}

function inspectProgram(item: OutsideItem, command: string, args: readonly string[], opts: InspectOptions, parts: Record<string, string>, codeKeys: Set<string>) {
  const { pins, warnings } = checkPackages(item, command, args);
  const program = resolveProgram(command, item, opts);
  const programKey = programName(command);
  const interpreter = INTERPRETER.test(programKey);
  const codeProgram = interpreter || (programKey === "uv" && args[0] === "run");
  const ignoreData = item.kind === "mcp-server" && item.layer === "user";
  const dataSeen = new Set<string>();
  const noteData = (label: string): void => {
    if (!ignoreData) return;
    const folderPrefix = `file ${label === "." ? "" : `${label}/`}`;
    for (const key of codeKeys) if (key === `file ${label}` || key.startsWith(folderPrefix)) return;
    dataSeen.add(label);
  };
  const addFile = (label: string, abs: string, code = false): void => {
    const codeFile = code || isCodeFile(abs);
    if (!codeFile && ignoreData) return noteData(label);
    if (!codeFile && opts.codeFileCache) return;
    const key = `file ${label}`;
    const maxBytes = item.layer !== "user" ? MAX_PROJECT_FILE_BYTES : undefined;
    const digest = cachedDigest(abs, label, maxBytes, codeFile ? opts.codeFileCache : undefined);
    if (parts[key] === undefined) pins.push(`${key} ${digest.slice(0, 12)}`);
    parts[key] = digest;
    if (codeFile) { codeKeys.add(key); dataSeen.delete(label); }
  };
  const addFolder = (label: string, abs: string, code = false): void => {
    if (!code && ignoreData) return noteData(label);
    const prefix = label === "." ? "" : `${label}/`;
    const maxBytes = item.layer !== "user" ? MAX_PROJECT_FILE_BYTES : undefined;
    const cache = code ? opts.codeFileCache : undefined;
    const entries = hashFolder(abs, (file) => cachedDigest(file, label, maxBytes, cache));
    for (const [name, hash] of Object.entries(entries)) {
      const key = `file ${prefix}${name}`;
      parts[key] = hash;
      if (code) codeKeys.add(key);
    }
    if (code) for (const seen of [...dataSeen]) if (seen === label || seen.startsWith(prefix)) dataSeen.delete(seen);
  };
  const coveredFolders = new Set<string>();
  for (const [name, value] of Object.entries(item.env)) {
    const loader = isLoaderEnv(name);
    if (loader && item.layer !== "user") {
      throw new OutsideItemError(`variable ${name} can load extra code or settings and is not allowed in a project item`);
    }
    if (item.layer === "user" && !loader) continue;
    const { paths, unclosed } = envCandidates(value);
    if (unclosed && loader) throw new OutsideItemError(`variable ${name} has an unclosed quote`);
    const upper = name.toUpperCase();
    const requireFallback = upper === "NODE_OPTIONS" || upper === "BUN_OPTIONS";
    const folders: Array<{ label: string; abs: string }> = [];
    for (const cand of paths) {
      let path: NamedPath | null;
      try {
        path = namedPath(cand, item.projectRoot);
        if (requireFallback && (!path || path.state === "missing")) path = requirePath(cand, item.projectRoot) ?? path;
      } catch {
        if (candidateExists(cand, item.projectRoot)) {
          throw new OutsideItemError(`variable ${name} names a file that cannot be checked`);
        }
        continue;
      }
      if (path?.state === "file") addFile(path.label, path.abs, loader);
      else if (loader && path?.state === "folder" && !folders.some((folder) => folder.abs === path.abs)) {
        folders.push({ label: path.label, abs: path.abs });
      }
    }
    if (loader) {
      const uncovered: string[] = [];
      const general = isGeneralFolderEnv(name);
      for (const folder of folders) {
        if (general) {
          uncovered.push(folder.label);
          continue;
        }
        if (coveredFolders.has(folder.abs)) continue;
        try {
          addFolder(folder.label, folder.abs, true);
          coveredFolders.add(folder.abs);
        } catch (e) {
          if (item.kind === "hook") {
            const reason = e instanceof OutsideItemError ? e.message : "it cannot be read";
            throw new OutsideItemError(`variable ${name} names the folder ${folder.label}, which cannot be checked: ${reason}`);
          }
          uncovered.push(folder.label);
        }
      }
      const base = `variable ${name} can load extra code or settings`;
      if (uncovered.length === 0) warnings.push(base);
      else if (uncovered.length === 1) warnings.push(`${base}; files inside the folder ${uncovered[0]} are not covered by this approval`);
      else warnings.push(`${base}; files inside the folders ${uncovered.join(", ")} are not covered by this approval`);
    }
  }
  parts["command"] = sha256Hex(command);
  // A well-known runner or interpreter found on the PATH is updated often; the package version or script it runs is the pin.
  if (program.named || !(interpreter || isRunner(command, args))) addFile(program.named?.label ?? `program ${command}`, program.hashed, true);

  const use = packagesOf(command, args);
  const specs = new Set(use.type === "packages" ? use.specs : []);
  let scriptSeen = !interpreter;
  let appArgs = !codeProgram || (programKey === "deno" && args[0] === "eval");
  let expectValue = false;
  let jarValue = false;
  const finalArgs = args.map((arg, i) => {
    parts[`argument ${i + 1}`] = sha256Hex(arg);
    if (specs.has(arg)) {
      if (!PACKAGE_SCHEME.test(arg)) {
        const local = namedPath(arg, item.projectRoot);
        if (local?.state === "file") addFile(local.label, local.abs, true);
        else if (local?.state === "folder") addFolder(local.label, local.abs, true);
      }
      return arg;
    }
    const { prefix, value, path } = splitArg(arg, args[i - 1], item.projectRoot);
    const argCode = codeProgram && !appArgs;
    let beginApp = false;
    let isValue = false;
    if (argCode && expectValue) {
      expectValue = false;
      isValue = true;
      if (jarValue) {
        jarValue = false;
        beginApp = true;
      }
    } else if (argCode) {
      if (arg !== "--" && isInlineFlag(programKey, arg)) beginApp = true;
      else if (arg.startsWith("-") && arg.length > 1) {
        const takesValue = VALUE_FLAG.test(arg) || (programKey === "ts-node" && TS_NODE_VALUE_FLAGS.has(arg));
        if (!arg.includes("=") && takesValue && !/^-[A-Za-z].+/.test(arg)) {
          expectValue = true;
          if (programKey === "java" && arg === "-jar") jarValue = true;
        }
      } else if (!arg.startsWith("-") && path?.state === "file") beginApp = true;
    }
    if (beginApp) appArgs = true;
    if (!path) return arg;
    if (path.state === "file") addFile(path.label, path.abs, argCode);
    // An interpreter would look for `x.js` or `x/index.js` itself, and that file would be outside the hash.
    else if (!scriptSeen) throw new OutsideItemError(`${arg} must name an existing file`);
    else if (argCode || !ignoreData || CODE_FILE.test(path.abs)) parts[`path ${path.label}`] = path.state;
    else noteData(path.label);
    if (path.state === "file" && !prefix && !isValue) scriptSeen = true;
    return isFileUrl(value) ? arg : `${prefix}${path.abs}`;
  });
  const uvScript = programName(command) === "uv" && args[0] === "run" ? uvScriptArg(args) : undefined;
  if (uvScript) {
    const script = namedPath(uvScript, item.projectRoot);
    if (script?.state === "file" && hasUvScriptDependencies(script.abs)) {
      const problem = `${script.label} lists packages in its # /// script header that cannot be checked`;
      if (item.layer !== "user") throw new OutsideItemError(`${problem}; a project item must name one`);
      warnings.push(`${problem}, so what runs can change without a new question`);
    }
  }
  return { pins, warnings, dataFiles: [...dataSeen], start: Object.freeze({ file: program.file, args: Object.freeze([...program.before, ...finalArgs]) }) };
}

const MAX_SCRIPT_BYTES = 64 * 1024;

function readScriptFile(rawPath: string, item: OutsideItem): { text: string; digest: string } {
  const named = namedPath(rawPath, item.projectRoot);
  if (!named || named.state === "missing") throw new OutsideItemError(`the script ${rawPath} was not found`);
  if (named.state !== "file") throw new OutsideItemError(`the script ${rawPath} is not a regular file`);
  let listed;
  try {
    listed = lstatSync(named.abs);
  } catch {
    throw new OutsideItemError(`the script ${rawPath} was not found`);
  }
  if (listed.isSymbolicLink()) throw new OutsideItemError(`the script ${rawPath} is a link; name the file itself`);
  if (!listed.isFile()) throw new OutsideItemError(`the script ${rawPath} is not a regular file`);
  let fd: number;
  try {
    fd = openSync(named.abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new OutsideItemError(`the script ${rawPath} is a link; name the file itself`);
    throw new OutsideItemError(`the script ${rawPath} could not be read`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new OutsideItemError(`the script ${rawPath} is not a regular file`);
    if (stat.size > MAX_SCRIPT_BYTES) throw new OutsideItemError(`the script ${rawPath} is larger than 64 KB`);
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(8192);
    for (let n = readSync(fd, chunk, 0, chunk.length, null); n > 0; n = readSync(fd, chunk, 0, chunk.length, null)) {
      total += n;
      if (total > MAX_SCRIPT_BYTES) throw new OutsideItemError(`the script ${rawPath} is larger than 64 KB`);
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    const bytes = Buffer.concat(chunks);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new OutsideItemError(`the script ${rawPath} is not valid UTF-8`);
    }
    return { text, digest: sha256Hex(bytes) };
  } finally {
    closeSync(fd);
  }
}

/** Reads the item as it is on disk now. The approval, the start and the card all use this one answer. */
export function inspectItem(item: OutsideItem, opts: InspectOptions): Inspected {
  const parts: Record<string, string> = {};
  const codeKeys = new Set<string>();
  let pins: string[] = [];
  let warnings: string[] = [];
  let dataFiles: string[] = [];
  let start: ItemStart | undefined;
  let scriptText: string | undefined;
  for (const [name, value] of Object.entries(item.env)) parts[`variable ${name}`] = sha256Hex(value);
  for (const [name, value] of Object.entries(item.headers)) parts[`header ${name}`] = sha256Hex(value);
  for (const [name, value] of Object.entries(item.settings)) parts[`setting ${name}`] = sha256Hex(canonical(value));
  if (item.run.type === "http") parts["address"] = sha256Hex(item.run.url);
  if (item.run.type === "folder") {
    const folder = namedPath(item.run.path, item.projectRoot);
    if (!folder || folder.state !== "folder") throw new OutsideItemError(`the folder ${item.run.path} was not found`);
    for (const [name, hash] of Object.entries(hashFolder(folder.abs))) {
      parts[`file ${name}`] = hash;
      pins.push(`file ${name} ${hash.startsWith("link:") ? hash : hash.slice(0, 12)}`);
      codeKeys.add(`file ${name}`);
    }
  }
  if (item.run.type === "program") ({ pins, warnings, dataFiles, start } = inspectProgram(item, item.run.command, item.run.args, opts, parts, codeKeys));
  if (item.run.type === "script") {
    const script = readScriptFile(item.run.path, item);
    parts["script"] = script.digest;
    pins.push(`script ${script.digest.slice(0, 12)}`);
    codeKeys.add("script");
    scriptText = script.text;
  }
  const hash = sha256Hex(canonical({ kind: item.kind, name: item.name, owner: item.layer === "user" ? "user" : "project", parts }));
  const files: Record<string, string> = {};
  for (const key of [...codeKeys].sort()) if (parts[key] !== undefined) files[key] = parts[key];
  const codeHash = sha256Hex(
    canonical({
      kind: item.kind,
      name: item.name,
      layer: item.layer,
      definedIn: item.definedIn,
      folder: item.projectRoot ?? null,
      run: item.run,
      env: item.env,
      headers: item.headers,
      settings: item.settings,
      files,
    }),
  );
  return {
    hash,
    codeHash,
    parts,
    pins,
    warnings,
    ...(dataFiles.length ? { dataFiles } : {}),
    ...(start ? { start } : {}),
    ...(scriptText !== undefined ? { scriptText } : {}),
  };
}
