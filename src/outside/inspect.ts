import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, parse, resolve } from "node:path";
import { TextDecoder } from "node:util";
import { sha256Hex } from "../core/state-dir.ts";
import { containedIn } from "../tools/contracts.ts";
import { mapMsysWinPath } from "../tools/path-policy.ts";
import { resolveNodeBin } from "../tools/run_cmd/node-bin.ts";
import { resolveExecutable } from "../tools/run_cmd/resolve-exe.ts";
import {
  candidateExists,
  codeSettingError,
  envCandidates,
  fillForPath,
  hasReference,
  isCodeFolderEnv,
  isDeviceOrNetworkPath,
  isGeneralFolderEnv,
  isLoaderEnv,
  isPathStart,
  luaTemplateFolder,
  shownPathLabel,
} from "./env-paths.ts";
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
const NOT_COVERED = "not covered";

function missingPathHasFolder(abs: string): boolean {
  if (!isAbsolute(abs)) return false;
  const parent = dirname(abs);
  if (resolve(parent) === resolve(parse(parent).root)) return false;
  try {
    return statSync(parent).isDirectory();
  } catch {
    return false;
  }
}

function looksExplicit(path: string): boolean {
  return isAbsolute(path) || /^\.{1,2}(?:[\\/]|$)/.test(path) || /^~[\\/]/.test(path) || /^file:/i.test(path);
}

function isRelativeExplicit(path: string): boolean {
  return /^\.{1,2}(?:[\\/]|$)/.test(path);
}

function isTildePath(path: string): boolean {
  return /^~[\\/]/.test(path);
}

function explicitAbs(path: string, projectRoot: string | undefined): string | null {
  if (isFileUrl(path)) {
    try {
      return resolve(fileUrlPath(path));
    } catch {
      return null;
    }
  }
  if (isAbsolute(path)) return resolve(path);
  if (projectRoot && isRelativeExplicit(path)) return resolve(projectRoot, path);
  return null;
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
const isRunner = (command: string, args: readonly string[]): boolean => packagesOf(command, args).type === "packages";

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

function resolveProgram(command: string, item: OutsideItem, opts: InspectOptions, env: NodeJS.ProcessEnv): { file: string; before: string[]; named: NamedPath | null; hashed: string } {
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

function inspectProgram(item: OutsideItem, command: string, args: readonly string[], opts: InspectOptions, inspectEnv: NodeJS.ProcessEnv, parts: Record<string, string>, codeKeys: Set<string>) {
  const { pins, warnings } = checkPackages(item, command, args);
  const program = resolveProgram(command, item, opts, inspectEnv);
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
  const addFile = (label: string, abs: string, code = false, forceLimit = false): void => {
    const codeFile = code || isCodeFile(abs);
    if (!codeFile && ignoreData) return noteData(label);
    if (!codeFile && opts.codeFileCache) return;
    const key = `file ${label}`;
    const maxBytes = item.layer !== "user" || forceLimit ? MAX_PROJECT_FILE_BYTES : undefined;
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
  const coveredCodeFiles = new Set<string>();
  const coveredCodeFolders: string[] = [];
  const isCoveredByCode = (abs: string): boolean =>
    coveredCodeFiles.has(abs) || coveredCodeFolders.some((folder) => containedIn(folder, abs));
  const warnedNotCovered = new Set<string>();
  const notCovered = (what: string, label: string): void => {
    parts[`not covered ${label}`] = NOT_COVERED;
    const key = `${what}\0${label}`;
    if (warnedNotCovered.has(key)) return;
    warnedNotCovered.add(key);
    warnings.push(`${what} names ${label}, which can change without a new question; list it under code to have it checked`);
  };
  if ((item.kind === "hook" || item.kind === "mcp-server") && item.settings["code"] !== undefined) {
    const codePaths = item.settings["code"] as string[];
    for (const rawPath of codePaths) {
      let coded: NamedPath | null;
      try {
        coded = namedPath(rawPath, item.projectRoot);
        if (!coded && item.projectRoot && !isAbsolute(rawPath) && !isRelativeExplicit(rawPath) && !/^file:/i.test(rawPath)) {
          coded = namedPath(`./${rawPath}`, item.projectRoot);
        }
      } catch (e) {
        const reason = e instanceof OutsideItemError ? e.message : "it cannot be checked";
        throw new OutsideItemError(`code path ${rawPath} cannot be checked: ${reason}`);
      }
      if (!coded || coded.state === "missing") throw new OutsideItemError(`code path ${rawPath} was not found`);
      try {
        if (coded.state === "file") {
          addFile(coded.label, coded.abs, true, true);
          coveredCodeFiles.add(coded.abs);
        } else {
          addFolder(coded.label, coded.abs, true);
          coveredCodeFolders.push(coded.abs);
        }
      } catch (e) {
        const reason = e instanceof OutsideItemError ? e.message : "it cannot be checked";
        throw new OutsideItemError(`code path ${rawPath} cannot be checked: ${reason}`);
      }
    }
  }
  for (const [name, value] of Object.entries(item.env)) {
    const loader = isLoaderEnv(name);
    const codeFolderEnv = !loader && isCodeFolderEnv(name);
    if (loader && item.layer !== "user") {
      throw new OutsideItemError(`variable ${name} can load extra code or settings and is not allowed in a project item`);
    }
    const { paths, unclosed } = envCandidates(value);
    if (unclosed && loader) throw new OutsideItemError(`variable ${name} has an unclosed quote`);
    const upper = name.toUpperCase();
    const requireFallback = upper === "NODE_OPTIONS" || upper === "BUN_OPTIONS";
    const folders: Array<{ label: string; abs: string }> = [];
    const skipTargets = new Set<string>();
    const skipCommaParts = (target: string): void => {
      if (!target.includes(",")) return;
      for (const part of target.split(",")) {
        const trimmed = part.trim();
        if (trimmed && trimmed !== target) skipTargets.add(trimmed);
      }
    };
    const nameFailedExplicit = (target: string, label: string): void => {
      if (!looksExplicit(target) || luaTemplateFolder(target) !== null) return;
      if (isTildePath(target) || (item.layer === "user" && isRelativeExplicit(target))) {
        notCovered(`variable ${name}`, label);
        return;
      }
      const abs = explicitAbs(target, item.projectRoot);
      if (abs === null || missingPathHasFolder(abs) || candidateExists(target, item.projectRoot)) {
        if (!abs || !isCoveredByCode(abs)) notCovered(`variable ${name}`, label);
      }
    };
    for (const cand of paths) {
      const filled = fillForPath(cand, inspectEnv);
      if (filled === null) continue;
      const refd = hasReference(cand);
      const targets = refd ? envCandidates(filled).paths : [filled];
      const multiple = targets.length > 1;
      for (let targetIndex = 0; targetIndex < targets.length; targetIndex++) {
        const target = targets[targetIndex]!;
        if (skipTargets.has(target)) continue;
        const writtenLabel = multiple ? `${cand} (${targetIndex + 1})` : cand;
        if (loader) {
          let path: NamedPath | null;
          try {
            path = namedPath(target, item.projectRoot);
            if (requireFallback && (!path || path.state === "missing")) path = requirePath(target, item.projectRoot) ?? path;
          } catch {
            if (candidateExists(target, item.projectRoot)) {
              throw new OutsideItemError(`variable ${name} names a file that cannot be checked`);
            }
            continue;
          }
          if (path && refd) path = { ...path, label: writtenLabel };
          if (path && path.state !== "missing") skipCommaParts(target);
          if (path?.state === "file") addFile(path.label, path.abs, loader);
          else if (path?.state === "folder" && !folders.some((folder) => folder.abs === path.abs)) {
            folders.push({ label: path.label, abs: path.abs });
          }
          continue;
        }
        if (isTildePath(target)) {
          notCovered(`variable ${name}`, refd ? writtenLabel : target);
          continue;
        }
        if (isDeviceOrNetworkPath(target)) {
          if (!isCoveredByCode(target)) notCovered(`variable ${name}`, refd ? writtenLabel : shownPathLabel(target));
          continue;
        }
        let path: NamedPath | null = null;
        try {
          path = namedPath(target, item.projectRoot);
          if (
            !path &&
            item.layer !== "user" &&
            item.projectRoot &&
            !isAbsolute(target) &&
            !isRelativeExplicit(target) &&
            !/^file:/i.test(target) &&
            /[\\/]/.test(target)
          ) {
            try {
              const relative = namedPath(`./${target}`, item.projectRoot);
              if (relative?.state === "folder") path = relative;
            } catch {}
          }
        } catch (e) {
          if (item.layer !== "user") {
            const exists = candidateExists(target, item.projectRoot);
            const ledOut = e instanceof Error && /leads out/.test(e.message);
            if (exists && (!looksExplicit(target) || ledOut)) {
              throw new OutsideItemError(`variable ${name} names a file that cannot be checked`);
            }
            nameFailedExplicit(target, refd ? writtenLabel : shownPathLabel(target));
          } else {
            nameFailedExplicit(target, refd ? writtenLabel : shownPathLabel(target));
          }
          continue;
        }
        if (!path) {
          if (looksExplicit(target)) nameFailedExplicit(target, refd ? writtenLabel : shownPathLabel(target));
          continue;
        }
        if (path.state !== "missing") skipCommaParts(target);
        const label = refd ? writtenLabel : path.label;
        if (path.state === "file") {
          if (isCodeFile(path.abs)) {
            if (item.layer !== "user") {
              try {
                addFile(label, path.abs, true);
              } catch (e) {
                if (refd) throw new OutsideItemError(`variable ${name} names a file that cannot be checked`);
                throw e;
              }
            } else {
              try {
                addFile(label, path.abs, true);
              } catch {
                if (!isCoveredByCode(path.abs)) notCovered(`variable ${name}`, label);
              }
            }
          } else if (item.layer !== "user") {
            try {
              addFile(label, path.abs, false);
            } catch (e) {
              if (refd) throw new OutsideItemError(`variable ${name} names a file that cannot be checked`);
              throw e;
            }
          } else if (!isCoveredByCode(path.abs)) notCovered(`variable ${name}`, label);
        } else if (path.state === "folder") {
          if (codeFolderEnv && !isCoveredByCode(path.abs)) {
            try {
              addFolder(label, path.abs, true);
            } catch {
              notCovered(`variable ${name}`, label);
            }
          } else if (!isCoveredByCode(path.abs)) {
            notCovered(`variable ${name}`, label);
          }
        } else if (missingPathHasFolder(path.abs) && !isCoveredByCode(path.abs) && luaTemplateFolder(target) === null) {
          notCovered(`variable ${name}`, label);
        }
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
    else if (argCode || !ignoreData || CODE_FILE.test(path.abs)) {
      parts[`path ${path.label}`] = path.state;
      if (path.state === "folder" && !ignoreData && !isCoveredByCode(path.abs)) notCovered(`argument ${i + 1}`, path.label);
    } else noteData(path.label);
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
  const roots = item.projectRoot ? [opts.projectRoot, item.projectRoot] : [opts.projectRoot];
  const inspectEnv = envWithoutRoots(opts.env ?? process.env, roots);
  if ((item.kind === "hook" || item.kind === "mcp-server") && item.settings["code"] !== undefined) {
    if (item.run.type === "script") throw new OutsideItemError("code is not allowed for a script hook");
    if (item.run.type === "http") throw new OutsideItemError("code is not allowed for a url server");
    const bad = codeSettingError(item.settings["code"]);
    if (bad) throw new OutsideItemError(bad);
  }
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
  if (item.run.type === "program") ({ pins, warnings, dataFiles, start } = inspectProgram(item, item.run.command, item.run.args, opts, inspectEnv, parts, codeKeys));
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
