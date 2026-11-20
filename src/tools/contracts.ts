import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { APP_DIR, LEGACY_APP_DIRS } from "../core/app-name.ts";

import type { z } from "zod";

const realpath = realpathSync.native;

export type ToolTier = "read" | "write" | "spawn" | "network" | "gui" | "opaque" | "config" | "persistent";
export type EffectClass =
  | "read"
  | "file_write"
  | "git_commit"
  | "process_spawn"
  | "gui_action"
  | "network_call"
  | "external_service"
  | "spawn"
  | "opaque"
  | "self_config"
  | "persistent_effect";
export type Reversibility = "reversible" | "compensable" | "irreversible";

export const EFFECT_CLASS_RANK: Readonly<Record<EffectClass, number>> = Object.freeze({
  read: 0,
  file_write: 1,
  git_commit: 1,
  process_spawn: 2,
  gui_action: 3,
  network_call: 4,
  external_service: 4,
  spawn: 4,
  opaque: 5,
  self_config: 5,
  persistent_effect: 5,
});

export const ALWAYS_ASK_EFFECT_CLASSES: ReadonlySet<EffectClass> = new Set([
  "network_call",
  "external_service",
  "opaque",
  "self_config",
  "persistent_effect",
]);

export function isValidDeclaredEffectClass(declared: EffectClass, registryEffective: EffectClass): boolean {
  if (declared === registryEffective) return true;
  if (registryEffective === "self_config" || registryEffective === "persistent_effect") return false;
  return EFFECT_CLASS_RANK[declared] > EFFECT_CLASS_RANK[registryEffective];
}

export const SECRET_VALUE_PATTERNS: readonly RegExp[] = Object.freeze([
  // Dashed and underscored keys (sk-ant-, sk-proj-). \b keeps "task-12345678" and "ask-then-write" out;
  // the old unanchored sk- pattern refused writes containing them.
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /hf_[A-Za-z0-9]{8,}/g,
  /gh[pousr]_[A-Za-z0-9]{8,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[abcdeoprs]-[A-Za-z0-9-]{8,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
  /\bxapp-\d-[A-Za-z0-9-]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  // Fixed length: npm_package_version and friends are ordinary env names.
  /\bnpm_[A-Za-z0-9]{36}\b/g,
]);

export interface ToolContext {
  projectRoot: string;
  abs?: string;
  stateDir?: string;
  harnessRoot?: string;
  allowedRoots?: readonly string[];
}

export interface ResolvedTarget {
  abs: string;
  size: number;
  mtimeMs?: number;
  exists?: boolean;
  effectiveEffectClass?: EffectClass;
}

export interface CompensateSpec {
  description: string;
  run: (effectPayload: unknown, ctx: ToolContext) => void | Promise<void>;
}

export interface ToolDef {
  name: string;
  version?: string;
  // No volatile content: it is hashed into the registry version.
  description: string;
  inputSchema: z.ZodType;
  schemaVersion: number;
  tier: ToolTier;
  effectClass?: EffectClass;
  reversibility?: Reversibility;
  compensate?: CompensateSpec;
  paths?: string[];
  autoGrant?: boolean;
  validate: (args: unknown, projectRoot: string) => string | null;
  resolve?: (args: unknown, projectRoot: string, opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string }) => ResolvedTarget | { reason: string };
  run: (args: unknown, ctx: ToolContext) => unknown | Promise<unknown>;
}

export function effectClassOf(def: Pick<ToolDef, "effectClass" | "tier">): EffectClass {
  return def.effectClass ?? (def.tier === "read" ? "read" : "file_write");
}

// The semantic reason must win: tests and logs pin the existing deny strings.
export function schemaDenyReason(issues: readonly z.core.$ZodIssue[], semanticReason: string | null): string {
  if (semanticReason) return semanticReason;
  const unknown = issues.flatMap((i) => (i.code === "unrecognized_keys" ? i.keys : []));
  if (unknown.length > 0) return `unknown argument${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}`;
  const first = issues[0];
  const at = first && first.path.length > 0 ? first.path.join(".") : "args";
  return `invalid argument ${at}`;
}

export function schemaIssueDetail(issues: readonly z.core.$ZodIssue[]): string {
  return issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ");
}

export function schemaCheck(
  def: Pick<ToolDef, "inputSchema">,
  args: unknown,
  semantic: () => string | null,
): string | null {
  const parsed = def.inputSchema.safeParse(args);
  if (parsed.success) return null;
  return schemaDenyReason(parsed.error.issues, semantic());
}

export function deriveValidate(
  inputSchema: z.ZodType,
  semantic: (args: unknown, projectRoot: string) => string | null,
): ToolDef["validate"] {
  return (args, projectRoot) => {
    let memo: string | null | undefined;
    const sem = () => (memo === undefined ? (memo = semantic(args, projectRoot)) : memo);
    return schemaCheck({ inputSchema }, args, sem) ?? sem();
  };
}

export type ResolveInRoot =
  | { status: "ok"; abs: string }
  | { status: "missing" }
  | { status: "escape" }
  | { status: "unreadable"; detail: string };

const DOS_DEVICE_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "clock$",
  "conin$",
  "conout$",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "com\u00b9",
  "com\u00b2",
  "com\u00b3",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
  "lpt\u00b9",
  "lpt\u00b2",
  "lpt\u00b3",
]);

const SHORT_NAME_8_3_RE = /~\d+(\.[^.]*)?$/;

export function sanitizePathInput(p: string): { ok: true; segments: string[] } | { ok: false; reason: string } {
  if (typeof p !== "string" || p.length === 0) {
    return { ok: false, reason: "path must be a non-empty string" };
  }
  if (/[\0-\x1f\x7f]/.test(p)) {
    return { ok: false, reason: "malformed path: control characters rejected" };
  }
  if (/^[/\\]{2}/.test(p) || /^[/\\]\?\?[/\\]/.test(p)) {
    return { ok: false, reason: "UNC and device namespace paths are rejected" };
  }
  let remainder = p;
  if (process.platform === "win32") {
    if (/^[a-zA-Z]:(?![/\\])/.test(p)) {
      return { ok: false, reason: "drive-relative paths are rejected" };
    }
    const driveMatch = /^[a-zA-Z]:(?=[/\\])/.exec(p);
    if (driveMatch) {
      remainder = p.slice(driveMatch[0].length);
    }
  }
  const rawSegments = remainder.split(/[/\\]/).filter((s) => s.length > 0);
  for (const seg of rawSegments) {
    if (process.platform === "win32" && seg.includes(":")) {
      return { ok: false, reason: "alternate data streams not allowed in paths" };
    }
    if (seg !== "." && seg !== "..") {
      if (seg.endsWith(".") || seg.endsWith(" ")) {
        return { ok: false, reason: `trailing dot or space rejected in path segment: ${seg}` };
      }
      if (SHORT_NAME_8_3_RE.test(seg)) {
        return { ok: false, reason: `8.3 short-name segment rejected: ${seg}` };
      }
      const dotIdx = seg.indexOf(".");
      const stemRaw = dotIdx >= 0 ? seg.slice(0, dotIdx) : seg;
      const stem = stemRaw.replace(/[ .]+$/g, "").toLowerCase();
      if (DOS_DEVICE_NAMES.has(stem)) {
        return { ok: false, reason: `reserved Windows device name rejected: ${seg}` };
      }
    }
  }
  return { ok: true, segments: rawSegments };
}

export function norm(s: string): string {
  const noDevicePrefix = s.replace(/^\\\\\?\\(UNC\\)?/, (_m, unc) => (unc ? "\\\\" : ""));
  const noDotPrefix = noDevicePrefix.replace(/^\\\\\.\\/, "");
  return process.platform === "win32" ? noDotPrefix.toLowerCase() : noDotPrefix;
}

export function hashCanonicalPath(abs: string): string {
  return createHash("sha256").update(norm(abs)).digest("hex");
}

export function containedIn(rootReal: string, targetReal: string): boolean {
  const r = norm(rootReal);
  const t = norm(targetReal);
  if (t === r) return true;
  return t.startsWith(r.endsWith(sep) ? r : r + sep);
}

export function rootRealOf(projectRoot: string): string | null {
  try {
    return realpath(projectRoot);
  } catch {
    return null;
  }
}

const SECRET_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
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
  ".pypirc",
]);

const SECRET_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".db", ".db-wal", ".db-shm"]);

function canonicalizeNearestAncestor(p: string): string {
  let cur = resolve(p);
  const missing: string[] = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return resolve(p);
    missing.unshift(basename(cur));
    cur = parent;
  }
  const realBase = realpath(cur);
  return missing.length > 0 ? join(realBase, ...missing) : realBase;
}

function safeCanonicalAbs(absPath: string): string {
  if (!isAbsolute(absPath)) return absPath;
  try {
    return canonicalizeNearestAncestor(absPath);
  } catch {
    return absPath;
  }
}

function safeCanonicalDir(dir: string): string {
  try {
    return canonicalizeNearestAncestor(dir);
  } catch {
    return resolve(dir);
  }
}

function matchesSecretPathComponents(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  if (lower.endsWith("/.git/config") || lower === ".git/config") return true;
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

export function isSecretPath(absPath: string, stateDir?: string): boolean {
  const canonicalAbs = safeCanonicalAbs(absPath);
  if (stateDir) {
    const stateReal = safeCanonicalDir(stateDir);
    if (containedIn(stateReal, canonicalAbs) || containedIn(stateReal, absPath)) return true;
  }
  if (matchesSecretPathComponents(canonicalAbs)) return true;
  return canonicalAbs !== absPath && matchesSecretPathComponents(absPath);
}

function matchesSelfConfigPathSuffix(targetPath: string): boolean {
  const rawLower = targetPath.replace(/\\/g, "/").toLowerCase();
  const lower = rawLower.startsWith("/") ? rawLower : "/" + rawLower;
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

export function isSelfConfigPath(absPath: string, harnessRoot?: string): boolean {
  const canonicalAbs = safeCanonicalAbs(absPath);
  const harnessRootReal = harnessRoot ? safeCanonicalDir(harnessRoot) : undefined;
  if (harnessRootReal && (containedIn(harnessRootReal, canonicalAbs) || containedIn(harnessRootReal, absPath))) {
    return true;
  }
  if (matchesSelfConfigPathSuffix(canonicalAbs)) return true;
  return canonicalAbs !== absPath && matchesSelfConfigPathSuffix(absPath);
}

const CRITICAL_DENY_PREFIXES_POSIX = ["/etc", "/usr", "/bin", "/sbin", "/lib", "/System", "/Library"];
const CRITICAL_DENY_BASENAMES = new Set([
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
]);

export function isCriticalDeniedPath(absPath: string): boolean {
  const normalized = absPath.replace(/\\/g, "/");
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

function extractRelativeSegmentsForRoot(baseInput: string, baseReal: string, p: string): string[] | null {
  const inputResolved = resolve(baseInput);
  if (!isAbsolute(p)) {
    if (!containedIn(inputResolved, resolve(inputResolved, p))) return null;
    if (!containedIn(baseReal, resolve(baseReal, p))) return null;
    return p.split(/[/\\]/).filter((s) => s.length > 0);
  }
  const pSegs = p.replace(/^\\\\\?\\(UNC\\)?/, (_m, unc) => (unc ? "\\\\" : "")).split(/[/\\]/).filter((s) => s.length > 0);
  const tryPrefix = (prefixPath: string): string[] | null => {
    if (!containedIn(prefixPath, resolve(p))) return null;
    const baseSegs = prefixPath
      .replace(/^\\\\\?\\(UNC\\)?/, (_m, unc) => (unc ? "\\\\" : ""))
      .split(/[/\\]/)
      .filter((s) => s.length > 0);
    if (pSegs.length < baseSegs.length) return null;
    for (let i = 0; i < baseSegs.length; i++) {
      if (norm(pSegs[i]) !== norm(baseSegs[i])) return null;
    }
    return pSegs.slice(baseSegs.length);
  };
  return tryPrefix(baseReal) ?? tryPrefix(inputResolved);
}

function walkRelativeSegmentsInRoot(
  rootReal: string,
  relSegments: readonly string[],
): { ok: true; canonicalTarget: string; existed: boolean } | { ok: false; status: "escape" | "unreadable"; reason: string } {
  let cur = rootReal;
  for (let i = 0; i < relSegments.length; i++) {
    const seg = relSegments[i];
    if (seg === ".") continue;
    if (seg === "..") {
      if (norm(cur) === norm(rootReal)) {
        return { ok: false, status: "escape", reason: "path escapes allowed root" };
      }
      const parent = dirname(cur);
      if (!containedIn(rootReal, parent)) {
        return { ok: false, status: "escape", reason: "path escapes allowed root" };
      }
      cur = parent;
      continue;
    }
    const next = join(cur, seg);
    let lst;
    try {
      lst = lstatSync(next);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const tail = relSegments.slice(i);
        for (const tSeg of tail) {
          if (tSeg === "." || tSeg === "..") {
            return { ok: false, status: "escape", reason: "dot segment after missing ancestor rejected" };
          }
          if (SHORT_NAME_8_3_RE.test(tSeg)) {
            return { ok: false, status: "unreadable", reason: `8.3 short-name segment rejected: ${tSeg}` };
          }
        }
        return { ok: true, canonicalTarget: join(cur, ...tail), existed: false };
      }
      return { ok: false, status: "unreadable", reason: `unreadable segment: ${seg}` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, status: "escape", reason: `symlink segment rejected: ${seg}` };
    }
    let realNext: string;
    try {
      realNext = realpath(next);
    } catch {
      return { ok: false, status: "unreadable", reason: `realpath failed on segment: ${seg}` };
    }
    if (!containedIn(rootReal, realNext)) {
      return { ok: false, status: "escape", reason: `path escapes allowed root at segment: ${seg}` };
    }
    const realBase = realNext.split(/[/\\]/).pop() ?? "";
    const sameBase =
      process.platform === "win32" ? realBase.toLowerCase() === seg.toLowerCase() : realBase === seg;
    if (!sameBase || SHORT_NAME_8_3_RE.test(realBase)) {
      return { ok: false, status: "unreadable", reason: `8.3 alias or non-canonical segment rejected: ${seg} -> ${realBase}` };
    }
    if (i < relSegments.length - 1 && !lst.isDirectory()) {
      return { ok: false, status: "unreadable", reason: `not a directory: ${seg}` };
    }
    cur = realNext;
  }
  return { ok: true, canonicalTarget: cur, existed: true };
}

export function verifyCanonicalExistingChain(rootReal: string, targetLexical: string): { ok: true; canonicalTarget: string; existed: boolean } | { ok: false; reason: string } {
  const relSegments = extractRelativeSegmentsForRoot(rootReal, rootReal, targetLexical);
  if (!relSegments) {
    return { ok: false, reason: "path escapes allowed root" };
  }
  const res = walkRelativeSegmentsInRoot(rootReal, relSegments);
  if (!res.ok) return { ok: false, reason: res.reason };
  return { ok: true, canonicalTarget: res.canonicalTarget, existed: res.existed };
}

// Answers where the path points, never what it is: callers must still stat the result.
export function resolveInRoot(projectRoot: string, p: string): ResolveInRoot {
  if (!isAbsolute(projectRoot)) return { status: "unreadable", detail: "project root must be absolute" };
  const sanitized = sanitizePathInput(p);
  if (!sanitized.ok) return { status: "unreadable", detail: sanitized.reason };
  const rootReal = rootRealOf(projectRoot);
  if (!rootReal) return { status: "unreadable", detail: "project root unreachable" };
  const relSegments = extractRelativeSegmentsForRoot(projectRoot, rootReal, p);
  if (!relSegments) return { status: "escape" };
  const walked = walkRelativeSegmentsInRoot(rootReal, relSegments);
  if (!walked.ok) {
    if (walked.status === "escape") return { status: "escape" };
    return { status: "unreadable", detail: walked.reason };
  }
  if (!walked.existed) return { status: "missing" };
  return { status: "ok", abs: walked.canonicalTarget };
}

export function resolveInAllowedRoots(
  projectRoot: string,
  allowedRoots: readonly string[],
  p: string,
): { status: "ok"; abs: string; inProjectRoot: boolean; matchedRootReal: string; existed: boolean } | { status: "missing"; candidateAbs: string; inProjectRoot: boolean; matchedRootReal: string } | { status: "escape" } | { status: "unreadable"; detail: string } {
  if (!isAbsolute(projectRoot)) return { status: "unreadable", detail: "project root must be absolute" };
  const sanitized = sanitizePathInput(p);
  if (!sanitized.ok) return { status: "unreadable", detail: sanitized.reason };
  const rootReal = rootRealOf(projectRoot);
  if (!rootReal) return { status: "unreadable", detail: "project root unreachable" };

  const tryAgainstRoot = (baseInput: string, baseReal: string, isPrimary: boolean) => {
    const relSegments = extractRelativeSegmentsForRoot(baseInput, baseReal, p);
    if (!relSegments) return null;
    const walked = walkRelativeSegmentsInRoot(baseReal, relSegments);
    if (!walked.ok) {
      return { status: "error" as const, errStatus: walked.status, err: walked.reason };
    }
    if (isCriticalDeniedPath(walked.canonicalTarget)) {
      return { status: "error" as const, errStatus: "unreadable" as const, err: `critical OS/user path denied: ${p}` };
    }
    if (walked.existed) {
      return {
        status: "ok" as const,
        abs: walked.canonicalTarget,
        inProjectRoot: isPrimary,
        matchedRootReal: baseReal,
        existed: true,
      };
    }
    return {
      status: "missing" as const,
      candidateAbs: walked.canonicalTarget,
      inProjectRoot: isPrimary,
      matchedRootReal: baseReal,
    };
  };

  const primaryRes = tryAgainstRoot(projectRoot, rootReal, true);
  if (primaryRes) {
    if (primaryRes.status === "error") {
      if (primaryRes.errStatus === "escape") return { status: "escape" };
      return { status: "unreadable", detail: primaryRes.err };
    }
    return primaryRes;
  }

  if (isAbsolute(p)) {
    for (const ar of allowedRoots) {
      if (!isAbsolute(ar)) continue;
      const arReal = rootRealOf(ar);
      if (!arReal) continue;
      const res = tryAgainstRoot(ar, arReal, containedIn(rootReal, arReal));
      if (res) {
        if (res.status === "error") {
          if (res.errStatus === "escape") return { status: "escape" };
          return { status: "unreadable", detail: res.err };
        }
        return res;
      }
    }
  }

  return { status: "escape" };
}

export function statRegular(abs: string): { size: number; mtimeMs: number; nlink: number } | null {
  try {
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1) return null;
    const st = statSync(abs);
    return st.isFile() && st.nlink <= 1 ? { size: st.size, mtimeMs: st.mtimeMs, nlink: st.nlink } : null;
  } catch {
    return null;
  }
}
