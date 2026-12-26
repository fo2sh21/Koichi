import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { APP_DIR, LEGACY_APP_DIRS, USER_CONFIG_ENV } from "../core/app-name.ts";
import { userConfigPathForState } from "../core/user-config-path.ts";
import { canonicalPathMemo, realpath } from "./path-memo.ts";
import { containedIn } from "./paths.ts";

const SECRET_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  APP_DIR,
  ...LEGACY_APP_DIRS,
]);

const SECRET_BASENAMES = new Set([
  ".env",
  ".envrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "secrets.yml",
  ".git-credentials",
  ".npmrc",
  ".netrc",
  "_netrc",
  ".pypirc",
]);

const SECRET_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".db", ".db-wal", ".db-shm"]);

// These can point an installer at another package source, which runs a stranger's code later.
const PACKAGE_SETTINGS_BASENAMES = new Set([
  "pip.conf",
  "pip.ini",
  "uv.toml",
  ".condarc",
  "condarc",
  "bunfig.toml",
  ".bunfig.toml",
  ".yarnrc",
  ".yarnrc.yml",
  "nuget.config",
  ".gemrc",
]);
const PACKAGE_SETTINGS_SUFFIXES = ["/pnpm/rc", "/.cargo/config", "/.cargo/config.toml", "/.bundle/config", "/.m2/settings.xml"];
const SKILL_FOLDERS = ["/.agents/skills", "/.claude/skills"];
const PROTECTED_SETTINGS_FOLDERS = [
  "/.cargo",
  "/.agents",
  "/.agents/skills",
  "/.claude",
  "/.claude/skills",
  "/.github/workflows",
  "/.vscode",
  "/.bundle",
  "/.m2",
  "/.git",
  "/.git/hooks",
  `/${APP_DIR.toLowerCase()}`,
];

function realpathOrMissing(p: string): string | null {
  try {
    return realpath(p);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || !existsSync(p)) return null;
    throw e;
  }
}

function canonicalizeNearestAncestor(p: string, memo = canonicalPathMemo()): string {
  let cur = resolve(p);
  const key = cur;
  const direct = memo?.get(key);
  if (direct !== undefined) return direct;
  const missing: string[] = [];
  let realBase = realpathOrMissing(cur);
  while (realBase === null) {
    const parent = dirname(cur);
    if (parent === cur) return resolve(p);
    missing.unshift(basename(cur));
    cur = parent;
    realBase = memo?.get(cur) ?? realpathOrMissing(cur);
  }
  memo?.set(cur, realBase);
  const result = missing.length > 0 ? join(realBase, ...missing) : realBase;
  memo?.set(key, result);
  return result;
}

export function safeCanonicalAbs(absPath: string, memo?: Map<string, string>): string {
  if (!isAbsolute(absPath)) return absPath;
  const key = resolve(absPath);
  const direct = memo?.get(key);
  if (direct !== undefined) return direct;
  try {
    return canonicalizeNearestAncestor(absPath, memo);
  } catch {
    return absPath;
  }
}

function safeCanonicalDir(dir: string, memo?: Map<string, string>): string {
  try {
    return canonicalizeNearestAncestor(dir, memo);
  } catch {
    return resolve(dir);
  }
}

function homeFallback(): string {
  try {
    return homedir();
  } catch {
    return "~";
  }
}

// Windows drops trailing dots and spaces from names, so "agents.md." is agents.md.
function comparablePath(targetPath: string): string {
  return targetPath
    .replace(/\\/g, "/")
    .toLowerCase()
    .split("/")
    .map((s) => {
      let name = s;
      if (process.platform === "win32" && !/^[a-z]:$/.test(name)) {
        const colon = name.indexOf(":");
        if (colon !== -1) name = name.slice(0, colon);
      }
      return name.replace(/[ .]+$/, "");
    })
    .join("/");
}

function rootedComparablePath(targetPath: string): string {
  const lower = comparablePath(targetPath);
  return lower.startsWith("/") ? lower : "/" + lower;
}

function matchesSecretPathComponents(targetPath: string): boolean {
  const lower = comparablePath(targetPath);
  if (lower.endsWith("/.git/config") || lower === ".git/config") return true;
  if (lower.endsWith("/gh/hosts.yml") || lower === "gh/hosts.yml") return true;
  if (lower.endsWith("/.docker/config.json") || lower === ".docker/config.json") return true;
  if (
    lower.includes("/.config/gcloud/") ||
    lower.endsWith("/.config/gcloud") ||
    lower === ".config/gcloud" ||
    lower.startsWith(".config/gcloud/")
  ) {
    return true;
  }
  const parts = lower.split("/").filter((s) => s.length > 0);
  for (const part of parts) {
    if (SECRET_DIR_SEGMENTS.has(part)) return true;
  }
  const base = parts[parts.length - 1] ?? "";
  if (SECRET_BASENAMES.has(base) || base.startsWith(".env.")) return true;
  for (const ext of SECRET_EXTENSIONS) {
    if (base.endsWith(ext)) return true;
  }
  return false;
}

export function isSecretPath(absPath: string, stateDir?: string, memo?: Map<string, string>): boolean {
  const canonicalAbs = safeCanonicalAbs(absPath, memo);
  if (stateDir) {
    const stateReal = safeCanonicalDir(stateDir, memo);
    if (containedIn(stateReal, canonicalAbs) || containedIn(stateReal, absPath)) return true;
  }
  const keyDirs = [join(homeFallback(), APP_DIR, "keys")];
  const keyOverride = process.env.KOICHI_KEY_DIR;
  if (keyOverride && keyOverride.length > 0) keyDirs.push(keyOverride);
  for (const dir of keyDirs) {
    const keyReal = safeCanonicalDir(dir, memo);
    if (containedIn(keyReal, canonicalAbs) || containedIn(keyReal, absPath)) return true;
  }
  if (matchesSecretPathComponents(canonicalAbs)) return true;
  return canonicalAbs !== absPath && matchesSecretPathComponents(absPath);
}

function homeSecretDirs(): string[] {
  const home = homeFallback();
  const dirs: string[] = [join(home, APP_DIR, "keys")];
  for (const seg of SECRET_DIR_SEGMENTS) dirs.push(join(home, seg));
  dirs.push(join(home, ".docker"), join(home, ".config", "gcloud"), join(home, ".config", "gh"));
  const keyOverride = process.env.KOICHI_KEY_DIR;
  if (keyOverride && keyOverride.length > 0) dirs.push(keyOverride);
  return dirs;
}

export function isSecretAncestorPath(
  absPath: string,
  opts?: { stateDir?: string; projectRoot?: string },
  memo?: Map<string, string>,
): boolean {
  const targetReal = safeCanonicalDir(absPath, memo);
  const rootReal = opts?.projectRoot ? safeCanonicalDir(opts.projectRoot, memo) : undefined;
  if (opts?.stateDir) {
    const stateReal = safeCanonicalDir(opts.stateDir, memo);
    // Test suites sometimes place stateDir inside projectRoot; keep in-workspace walks working.
    const bothInProject = rootReal !== undefined && containedIn(rootReal, targetReal) && containedIn(rootReal, stateReal);
    if (!bothInProject && (containedIn(targetReal, stateReal) || containedIn(absPath, stateReal))) {
      return true;
    }
  }
  for (const dir of homeSecretDirs()) {
    const dirReal = safeCanonicalDir(dir, memo);
    if (containedIn(targetReal, dirReal) || containedIn(absPath, dirReal)) return true;
  }
  return false;
}

export function canonicalFloorChecker(stateDir: string, projectRoot: string): (canonicalAbs: string) => boolean {
  const keyDirs = [join(homeFallback(), APP_DIR, "keys")];
  const keyOverride = process.env.KOICHI_KEY_DIR;
  if (keyOverride && keyOverride.length > 0) keyDirs.push(keyOverride);
  const dirs = [safeCanonicalDir(stateDir), ...keyDirs.map((d) => safeCanonicalDir(d))];
  const policy = policyFilePaths(projectRoot).flatMap((p) => [p, safeCanonicalAbs(p)]);
  return (abs) =>
    dirs.some((d) => containedIn(d, abs)) || matchesSecretPathComponents(abs) || policy.some((p) => samePath(abs, p));
}

export function policyFilePaths(projectRoot: string, stateDir?: string): string[] {
  const out: string[] = [];
  const userPath = process.env[USER_CONFIG_ENV];
  out.push(userPath !== undefined && userPath.length > 0 ? resolve(userPath) : resolve(join(homeFallback(), APP_DIR, "config.json")));
  if (stateDir !== undefined && stateDir.length > 0) {
    const beside = resolve(userConfigPathForState(stateDir));
    if (!out.some((p) => samePath(p, beside))) out.push(beside);
  }
  const appDir = resolve(join(projectRoot, APP_DIR));
  for (const name of ["policy.json", "config.json", "config.local.json"]) out.push(join(appDir, name));
  return out;
}

function samePath(a: string, b: string): boolean {
  return comparablePath(a) === comparablePath(b);
}

export function isPolicyWritePath(absPath: string, projectRoot: string, memo?: Map<string, string>, stateDir?: string): boolean {
  const cands = [resolve(absPath), safeCanonicalAbs(resolve(absPath), memo)];
  return policyFilePaths(projectRoot, stateDir).some((p) => {
    const targets = [p, safeCanonicalAbs(p, memo)];
    return cands.some((c) => targets.some((t) => samePath(c, t)));
  });
}

export function matchesSelfConfigPathSuffix(targetPath: string): boolean {
  const lower = rootedComparablePath(targetPath);
  return (
    lower.includes("/.git/hooks/") ||
    lower.endsWith("/.git/hooks") ||
    lower.includes("/.git/modules/") ||
    lower.endsWith("/.git/modules") ||
    lower.endsWith("/.vscode/tasks.json") ||
    lower.endsWith("/.vscode/launch.json") ||
    lower.endsWith("/.vscode/settings.json")
  );
}

export function isSelfConfigPath(absPath: string, harnessRoot?: string, memo?: Map<string, string>): boolean {
  const canonicalAbs = safeCanonicalAbs(absPath, memo);
  const harnessRootReal = harnessRoot ? safeCanonicalDir(harnessRoot, memo) : undefined;
  if (harnessRootReal && (containedIn(harnessRootReal, canonicalAbs) || containedIn(harnessRootReal, absPath))) {
    return true;
  }
  if (matchesSelfConfigPathSuffix(canonicalAbs)) return true;
  return canonicalAbs !== absPath && matchesSelfConfigPathSuffix(absPath);
}

function isProtectedSettingsFolderLower(lower: string): boolean {
  const trimmed = lower.replace(/\/+$/, "");
  return trimmed.length > 0 && PROTECTED_SETTINGS_FOLDERS.some((dir) => trimmed === dir || trimmed.endsWith(dir));
}

export function isProtectedSettingsFolderPath(targetPath: string): boolean {
  return isProtectedSettingsFolderLower(rootedComparablePath(targetPath));
}

function matchesSelfConfigWritePathSuffix(targetPath: string): boolean {
  const lower = rootedComparablePath(targetPath);
  if (isProtectedSettingsFolderLower(lower)) return true;
  if (lower.includes("/.github/workflows/") || lower.endsWith("/.github/workflows")) return true;
  const appSeg = `/${APP_DIR.toLowerCase()}/`;
  if (lower.includes(appSeg) || lower.endsWith(`/${APP_DIR.toLowerCase()}`)) return true;
  if (SKILL_FOLDERS.some((dir) => lower.includes(`${dir}/`) || lower.endsWith(dir))) return true;
  if (PACKAGE_SETTINGS_SUFFIXES.some((s) => lower.endsWith(s))) return true;
  const base = lower.split("/").pop() ?? "";
  return base === "agents.md" || base === "claude.md" || PACKAGE_SETTINGS_BASENAMES.has(base);
}

export function isSelfConfigWritePath(absPath: string, harnessRoot?: string, memo?: Map<string, string>): boolean {
  if (isSelfConfigPath(absPath, harnessRoot, memo)) return true;
  const canonicalAbs = safeCanonicalAbs(absPath, memo);
  if (matchesSelfConfigWritePathSuffix(canonicalAbs)) return true;
  return canonicalAbs !== absPath && matchesSelfConfigWritePathSuffix(absPath);
}

function matchesDotGitWriteSegments(targetPath: string): boolean {
  if (process.platform === "win32") return comparablePath(targetPath).split("/").includes(".git");
  return targetPath.replace(/\\/g, "/").split("/").includes(".git");
}

export function isDotGitWritePath(absPath: string, memo?: Map<string, string>): boolean {
  const canonicalAbs = safeCanonicalAbs(absPath, memo);
  if (matchesDotGitWriteSegments(canonicalAbs)) return true;
  return canonicalAbs !== absPath && matchesDotGitWriteSegments(absPath);
}

const CRITICAL_DENY_PREFIXES_POSIX = ["/etc", "/usr", "/bin", "/sbin", "/lib", "/System", "/Library"];
const CRITICAL_DENY_PREFIXES_WIN32_MSYS = ["/etc", "/usr", "/root", "/var", "/bin", "/sbin"];
const CRITICAL_DENY_BASENAMES = new Set([
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
]);

export function isWin32MsysCriticalPath(rawPath: string): boolean {
  if (process.platform !== "win32") return false;
  const lower = rawPath.replace(/\\/g, "/").toLowerCase();
  return CRITICAL_DENY_PREFIXES_WIN32_MSYS.some((p) => lower === p || lower.startsWith(`${p}/`));
}

export function mapMsysWinPath(rawPath: string): string {
  if (process.platform !== "win32") return rawPath;
  const m = /^\/(?:cygdrive[\\/])?([a-zA-Z])(?:[\\/](.*))?$/i.exec(rawPath);
  if (!m) return rawPath;
  const rest = (m[2] ?? "").replace(/\//g, "\\");
  return `${m[1]!.toUpperCase()}:\\${rest}`;
}

export function isCriticalDeniedPath(absPath: string): boolean {
  if (isWin32MsysCriticalPath(absPath)) return true;
  const normalized = mapMsysWinPath(absPath).replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  const base = lower.split("/").pop() ?? "";
  if (CRITICAL_DENY_BASENAMES.has(base)) return true;
  if (process.platform === "win32") {
    if (
      /^[a-z]:\/windows(\/|$)/.test(lower) ||
      /^[a-z]:\/program files(\/|$)/.test(lower) ||
      /^[a-z]:\/program files \(x86\)(\/|$)/.test(lower) ||
      lower.includes("/appdata/roaming/microsoft/windows/start menu/programs/startup")
    ) {
      return true;
    }
  } else {
    for (const prefix of CRITICAL_DENY_PREFIXES_POSIX) {
      const pLower = prefix.toLowerCase();
      if (lower === pLower || lower.startsWith(pLower + "/")) return true;
    }
  }
  return false;
}